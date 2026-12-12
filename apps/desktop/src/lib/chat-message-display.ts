import type {
  ClaudeStreamMessage,
  ContentBlock,
} from "@/stores/claude-chat-store";

/**
 * Pure derivation logic for the chat transcript list.
 *
 * Extracted from `ChatMessages` so the hot path is unit-testable and
 * fuzz-verifiable against a naive reference. The component re-renders these
 * derivations on every streaming delta; everything here is O(messages) with
 * zero allocations on the paths deltas hit most (no result messages yet ⇒ no
 * text scanning; stable tool-result map identity ⇒ memoized bubbles stay
 * mounted).
 */

export interface DisplayEntry {
  msg: ClaudeStreamMessage;
  /** Index into the raw messages array — stable under append-only streams,
   * unlike the position within the filtered list. Used as React key. */
  rawIndex: number;
  /** Nearest user message at or before this one (regenerate anchor). */
  precedingUserIndex: number;
}

/** True when every content block is a tool_result (these render inline in
 * their assistant bubble instead of as standalone user turns). */
export function isToolResultOnlyUserMessage(msg: ClaudeStreamMessage): boolean {
  if (msg.type !== "user") return false;
  const content = msg.message?.content;
  if (!Array.isArray(content)) return false;
  return content.every((block) => block.type === "tool_result");
}

/** tool_use_id → its result block, across all user messages. */
export function buildToolResultMap(
  messages: ClaudeStreamMessage[],
): Map<string, ContentBlock> {
  const map = new Map<string, ContentBlock>();
  for (const msg of messages) {
    if (msg.type === "user" && Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        if (block.type === "tool_result" && block.tool_use_id) {
          map.set(block.tool_use_id, block);
        }
      }
    }
  }
  return map;
}

/**
 * Keep the previous map object when contents are identical.
 *
 * The map is rebuilt whenever `messages` changes — which is every streaming
 * delta — but its *contents* only change when a tool result arrives. Reusing
 * the old object keeps `MessageBubble`'s shallow prop comparison stable so
 * memoized bubbles do not all re-render per token.
 */
export function stabilizeToolResultMap(
  prev: Map<string, ContentBlock>,
  next: Map<string, ContentBlock>,
): Map<string, ContentBlock> {
  if (prev.size === next.size) {
    let identical = true;
    for (const [key, value] of next) {
      if (prev.get(key) !== value) {
        identical = false;
        break;
      }
    }
    if (identical) return prev;
  }
  return next;
}

/**
 * Filter to displayable messages with their anchors, in one forward pass.
 *
 * Replaces the previous three-pass shape (Set of every trimmed assistant
 * text + filter + per-entry indexOf/backward scan). Assistant-text collection
 * is gated on any result message existing: during streaming there are none,
 * so the per-delta cost drops from O(total transcript bytes + trim allocs)
 * to a handful of type checks.
 */
export function buildDisplayEntries(
  messages: ClaudeStreamMessage[],
): DisplayEntry[] {
  let hasResultText = false;
  for (const msg of messages) {
    if (msg.type === "result" && typeof msg.result === "string") {
      hasResultText = true;
      break;
    }
  }

  const assistantTexts = new Set<string>();
  if (hasResultText) {
    for (const msg of messages) {
      if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text) {
            assistantTexts.add(block.text.trim());
          }
        }
      }
    }
  }

  const entries: DisplayEntry[] = [];
  let lastUserIndex = -1;

  messages.forEach((msg, rawIndex) => {
    if (msg.type === "user") {
      lastUserIndex = rawIndex;
    }

    if (msg.type === "system" && msg.subtype === "init") return;
    if (
      msg.type === "assistant" &&
      (msg.subtype === "context_truncation" ||
        msg.subtype === "context_compaction")
    ) {
      return;
    }
    if (
      msg.type !== "user" &&
      msg.type !== "assistant" &&
      msg.type !== "result"
    )
      return;
    if (isToolResultOnlyUserMessage(msg)) return;
    if (
      hasResultText &&
      msg.type === "result" &&
      msg.result &&
      assistantTexts.has(msg.result.trim())
    ) {
      return;
    }

    entries.push({ msg, rawIndex, precedingUserIndex: lastUserIndex });
  });

  return entries;
}

export interface ChatDisplayState {
  messages: ClaudeStreamMessage[];
  toolResultMap: Map<string, ContentBlock>;
  displayEntries: DisplayEntry[];
  /** Trimmed non-empty `result` texts present in `messages`, used to verify
   * that updating a tail `streaming_delta` cannot alter result deduplication. */
  allResultTexts: Set<string>;
}

/**
 * Links a tail-updated `streaming_delta` messages array to the exact previous
 * array it was derived from so `deriveChatDisplayState` can confirm prefix
 * identity in O(1) without scanning `0..len-2`.
 */
const streamingDeltaPrevMessages = new WeakMap<
  ClaudeStreamMessage[],
  ClaudeStreamMessage[]
>();

export function markStreamingDeltaMessages(
  prevMessages: ClaudeStreamMessage[],
  nextMessages: ClaudeStreamMessage[],
): void {
  streamingDeltaPrevMessages.set(nextMessages, prevMessages);
}

function collectResultTexts(messages: ClaudeStreamMessage[]): Set<string> {
  const texts = new Set<string>();
  for (const msg of messages) {
    if (msg.type === "result" && typeof msg.result === "string" && msg.result) {
      texts.add(msg.result.trim());
    }
  }
  return texts;
}

function messageTouchesResultText(
  msg: ClaudeStreamMessage,
  resultTexts: Set<string>,
): boolean {
  if (resultTexts.size === 0) return false;
  const content = msg.message?.content;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block.type === "text" && block.text) {
      if (resultTexts.has(block.text.trim())) {
        return true;
      }
    }
  }
  return false;
}

function hasIdenticalPrefix(
  prevMessages: ClaudeStreamMessage[],
  nextMessages: ClaudeStreamMessage[],
): boolean {
  if (streamingDeltaPrevMessages.get(nextMessages) === prevMessages) {
    return true;
  }
  const prefixLen = nextMessages.length - 1;
  for (let i = 0; i < prefixLen; i++) {
    if (prevMessages[i] !== nextMessages[i]) return false;
  }
  return true;
}

/**
 * Derive `toolResultMap` and `displayEntries` with an O(1) incremental fast
 * path for `streaming_delta` tail updates.
 *
 * When `messages` changes only by replacing the trailing `streaming_delta`
 * element (same length, identical prefix, and no result-deduplication
 * interaction), reuses `prevState.toolResultMap` and updates only the tail
 * `DisplayEntry`. Falls back to full `buildToolResultMap` +
 * `buildDisplayEntries` on any other change.
 */
export function deriveChatDisplayState(
  prevState: ChatDisplayState | null,
  messages: ClaudeStreamMessage[],
): ChatDisplayState {
  if (prevState && prevState.messages === messages) {
    return prevState;
  }

  if (
    prevState &&
    messages.length > 0 &&
    messages.length === prevState.messages.length
  ) {
    const lastIdx = messages.length - 1;
    const prevLast = prevState.messages[lastIdx];
    const nextLast = messages[lastIdx];
    if (
      prevLast?.type === "assistant" &&
      prevLast.subtype === "streaming_delta" &&
      nextLast?.type === "assistant" &&
      nextLast.subtype === "streaming_delta"
    ) {
      const prevEntries = prevState.displayEntries;
      const prevTail = prevEntries[prevEntries.length - 1];
      if (
        prevTail &&
        prevTail.rawIndex === lastIdx &&
        prevTail.msg === prevLast &&
        hasIdenticalPrefix(prevState.messages, messages) &&
        !messageTouchesResultText(prevLast, prevState.allResultTexts) &&
        !messageTouchesResultText(nextLast, prevState.allResultTexts)
      ) {
        if (prevLast === nextLast) {
          return {
            ...prevState,
            messages,
          };
        }
        const nextEntries = prevEntries.slice();
        nextEntries[nextEntries.length - 1] = {
          msg: nextLast,
          rawIndex: lastIdx,
          precedingUserIndex: prevTail.precedingUserIndex,
        };
        return {
          messages,
          toolResultMap: prevState.toolResultMap,
          displayEntries: nextEntries,
          allResultTexts: prevState.allResultTexts,
        };
      }
    }
  }

  const rawToolResultMap = buildToolResultMap(messages);
  const toolResultMap = prevState
    ? stabilizeToolResultMap(prevState.toolResultMap, rawToolResultMap)
    : rawToolResultMap;
  const displayEntries = buildDisplayEntries(messages);
  const allResultTexts = collectResultTexts(messages);

  return {
    messages,
    toolResultMap,
    displayEntries,
    allResultTexts,
  };
}
