import { useEffect, useRef } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { remove } from "@tauri-apps/plugin-fs";
import {
  CLAUDE_CODE_PROVIDER_ID,
  claudeCliOwnsTurn,
  useClaudeChatStore,
  type ClaudeStreamMessage,
  type TabState,
} from "@/stores/claude-chat-store";
import { useDocumentStore } from "@/stores/document-store";
import { useHistoryStore } from "@/stores/history-store";
import { useProposedChangesStore } from "@/stores/proposed-changes-store";
import { useSettingsStore } from "@/stores/settings-store";
import { readTexFileContent } from "@/lib/tauri/fs";
import { runCompile } from "@/lib/compile-orchestrator";
import { createLogger } from "@/lib/debug/logger";
import {
  getChatLabels,
  manviChatExitFailure,
  manviChatStartFailure,
} from "@/lib/chat-labels";
import {
  backendShowsSessionHistory,
  backendUsesNativeRuntime,
} from "@/lib/agent-backend";
import { completeSemanticTurn } from "@/lib/semantic-layer-bridge";
import {
  heartbeatPhaseFromMessage,
  isStreamHeartbeat,
  streamActivityPhaseFromMessage,
} from "@/lib/claude-stream-heartbeat";

const log = createLogger("claude-event");

let activeMountCount = 0;
let listenersReady = false;
const readyWaiters: Array<() => void> = [];
const mountReadyWaiters: Array<() => void> = [];

function flushWaiters(waiters: Array<() => void>) {
  while (waiters.length > 0) {
    waiters.shift()?.();
  }
}

export function areClaudeEventsReady(): boolean {
  return listenersReady;
}

/**
 * Resolves once the Tauri Claude stream event listeners are registered.
 *
 * - Default (`waitForMount: false`): awaits in-flight listener registration
 *   when `useClaudeEvents()` is mounted; resolves immediately when ready or
 *   when no listener hook is mounted (e.g. headless store unit tests).
 * - `waitForMount: true`: waits until `useClaudeEvents()` mounts and finishes
 *   registering all listeners (used by startup prompts while `WorkspaceLayout`
 *   lazy-loads).
 */
export function waitForClaudeEventsReady(options?: {
  waitForMount?: boolean;
}): Promise<void> {
  if (listenersReady) return Promise.resolve();
  if (options?.waitForMount) {
    return new Promise<void>((resolve) => {
      mountReadyWaiters.push(resolve);
    });
  }
  if (activeMountCount === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    readyWaiters.push(resolve);
  });
}

async function cleanupTemporaryFiles(paths: string[]) {
  await Promise.all(
    paths.map(async (path) => {
      try {
        await remove(path);
      } catch (err) {
        log.warn("failed to remove temporary chat file", {
          path,
          error: String(err),
        });
      }
    }),
  );
}

/** Backend event payload shapes (include tab_id for routing) */
interface ClaudeOutputPayload {
  tab_id: string;
  data: string;
}

interface ClaudeCompletePayload {
  tab_id: string;
  success: boolean;
}

interface ClaudeErrorPayload {
  tab_id: string;
  data: string;
}

/**
 * Hook that manages Tauri event listeners for Claude CLI streaming output.
 *
 * Listeners are kept alive at all times (no race condition with invoke).
 * Per-tab mutable state (pendingToolUses, hasTexChanges) is stored in Maps
 * keyed by tab_id so multiple tabs can stream concurrently.
 */
export function useClaudeEvents() {
  // Per-tab mutable state stored in refs so the long-lived listeners
  // always read the latest values without needing to be re-created.
  const pendingToolUsesRef = useRef(
    new Map<string, Map<string, { name: string; input: any }>>(),
  );
  const cancelledForAskRef = useRef(new Map<string, boolean>());
  const lastErrorRef = useRef(new Map<string, string>());
  const directProviderTabRef = useRef(new Map<string, boolean>());
  const listenersRef = useRef<UnlistenFn[]>([]);
  const msgCountRef = useRef(new Map<string, number>());
  const streamStartTimeRef = useRef(new Map<string, number>());
  const lastMsgTimeRef = useRef(new Map<string, number>());

  // ── One-time listener setup (mount only) ──
  useEffect(() => {
    function syncStreamingTabs(tabs: TabState[]) {
      for (const tab of tabs) {
        if (tab.isStreaming && !msgCountRef.current.has(tab.id)) {
          // New stream detected for this tab — initialize state
          pendingToolUsesRef.current.set(tab.id, new Map());
          cancelledForAskRef.current.set(tab.id, false);
          lastErrorRef.current.delete(tab.id);
          const providerKey = tab.sessionProviderKey ?? tab.providerKey;
          directProviderTabRef.current.set(
            tab.id,
            !!providerKey && providerKey !== CLAUDE_CODE_PROVIDER_ID,
          );
          msgCountRef.current.set(tab.id, 0);
          streamStartTimeRef.current.delete(tab.id);
          lastMsgTimeRef.current.delete(tab.id);
        } else if (!tab.isStreaming) {
          // Clean up finished tab state
          msgCountRef.current.delete(tab.id);
          streamStartTimeRef.current.delete(tab.id);
          lastMsgTimeRef.current.delete(tab.id);
        }
      }
      if (msgCountRef.current.size > 0) {
        const activeTabIds = new Set(tabs.map((t) => t.id));
        for (const tabId of msgCountRef.current.keys()) {
          if (!activeTabIds.has(tabId)) {
            msgCountRef.current.delete(tabId);
            streamStartTimeRef.current.delete(tabId);
            lastMsgTimeRef.current.delete(tabId);
            pendingToolUsesRef.current.delete(tabId);
            cancelledForAskRef.current.delete(tabId);
            lastErrorRef.current.delete(tabId);
            directProviderTabRef.current.delete(tabId);
          }
        }
      }
    }

    syncStreamingTabs(useClaudeChatStore.getState().tabs);
    const unsubscribeTabs = useClaudeChatStore.subscribe((state, prevState) => {
      if (state.tabs !== prevState.tabs) {
        syncStreamingTabs(state.tabs);
      }
    });
    function setUserVisibleError(tabId: string, message: string) {
      lastErrorRef.current.set(tabId, message);
      useClaudeChatStore.getState()._setError(tabId, message);
    }

    function providerErrorMessage(payload: string): string | null {
      const trimmed = payload.trim();
      if (!trimmed) return null;
      const lower = trimmed.toLowerCase();
      const looksProviderRelated =
        lower.includes("provider") ||
        lower.includes("openai") ||
        lower.includes("api key") ||
        lower.includes("unauthorized") ||
        lower.includes("401") ||
        lower.includes("403") ||
        lower.includes("404") ||
        lower.includes("429") ||
        lower.includes("too many requests") ||
        lower.includes("rate limit") ||
        lower.includes("invalid model") ||
        lower.includes("model access") ||
        lower.includes("tool_calls") ||
        lower.includes("unsupported parameter") ||
        lower.includes("does not support") ||
        lower.includes("base url");
      if (!looksProviderRelated) return null;
      return trimmed.length > 800 ? `${trimmed.slice(0, 800)}...` : trimmed;
    }

    async function registerProposedChange(
      filePath: string,
      toolUseId: string,
      toolName: string,
    ) {
      const docState = useDocumentStore.getState();
      const projectRoot = docState.projectRoot;
      // Normalize separators so a Windows back-slash path, a forward-slash path,
      // and absolute vs project-relative all match. The native model emits
      // project-relative paths (either separator); the CLI emits absolute ones.
      const norm = (p: string) => p.replace(/\\/g, "/");
      const fp = norm(filePath);
      const root = projectRoot ? norm(projectRoot).replace(/\/+$/, "") : null;
      let relativePath = fp;
      if (root && fp.toLowerCase().startsWith(root.toLowerCase())) {
        relativePath = fp.slice(root.length).replace(/^\/+/, "");
      }
      const file = docState.files.find(
        (f) =>
          norm(f.relativePath) === relativePath || norm(f.absolutePath) === fp,
      );
      if (!file) return;

      const oldContent = file.content ?? "";
      try {
        const newContent = await readTexFileContent(file.absolutePath);
        if (oldContent !== newContent) {
          useProposedChangesStore.getState().addChange({
            id: toolUseId,
            filePath: file.relativePath,
            absolutePath: file.absolutePath,
            oldContent,
            newContent,
            toolName,
          });
        }
      } catch {
        // readTexFileContent failed — not critical
      }
    }

    function elapsed(tabId: string) {
      const start = streamStartTimeRef.current.get(tabId);
      if (!start) return "";
      return `+${((performance.now() - start) / 1000).toFixed(1)}s`;
    }

    function handleStreamMessage(payload: ClaudeOutputPayload) {
      const { tab_id: tabId, data } = payload;

      let msg: ClaudeStreamMessage;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }

      const chatStore = useClaudeChatStore.getState();

      // Only process messages if this tab is still streaming
      const tab = chatStore.tabs.find((t) => t.id === tabId);
      if (isStreamHeartbeat(msg)) {
        if (tab?.isStreaming) {
          chatStore._noteStreamActivity(tabId, heartbeatPhaseFromMessage(msg));
        }
        return;
      }
      if (!tab?.isStreaming) return;

      // Streaming activity — reset the idle watchdog.
      chatStore._noteStreamActivity(tabId, streamActivityPhaseFromMessage(msg));

      const count = (msgCountRef.current.get(tabId) ?? 0) + 1;
      msgCountRef.current.set(tabId, count);
      const now = performance.now();
      if (count === 1) streamStartTimeRef.current.set(tabId, now);
      const lastTime = lastMsgTimeRef.current.get(tabId);
      const gap = lastTime ? ((now - lastTime) / 1000).toFixed(1) : "0";
      lastMsgTimeRef.current.set(tabId, now);

      // Log ALL message types with gap detection
      const contentTypes =
        msg.message?.content?.map((b: any) => b.type).join(",") ?? "";
      const gapWarning = Number(gap) > 10 ? ` GAP ${gap}s` : "";
      log.debug(
        `[${tabId}] ${elapsed(tabId)} #${count} type=${msg.type} sub=${msg.subtype ?? ""} content=[${contentTypes}] gap=${gap}s${gapWarning}`,
      );

      if (msg.type === "assistant") {
        const thinkingBlock = msg.message?.content?.find(
          (b: any) => b.type === "thinking",
        );
        if (thinkingBlock) {
          log.debug(
            `[${tabId}] ${elapsed(tabId)} thinking: ${(thinkingBlock.thinking || "").slice(0, 100)}`,
          );
        }
        const textBlock = msg.message?.content?.find(
          (b: any) => b.type === "text",
        );
        if (textBlock?.text) {
          log.debug(
            `[${tabId}] ${elapsed(tabId)} text: ${textBlock.text.slice(0, 100)}`,
          );
        }
        const toolBlock = msg.message?.content?.find(
          (b: any) => b.type === "tool_use",
        );
        if (toolBlock) {
          log.debug(
            `[${tabId}] ${elapsed(tabId)} tool_use: ${toolBlock.name} ${toolBlock.input?.file_path ?? ""}`,
          );
        }
      }
      if (msg.type === "user" && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === "tool_result") {
            const preview =
              typeof block.content === "string"
                ? block.content.slice(0, 80)
                : JSON.stringify(block.content)?.slice(0, 80);
            log.debug(
              `[${tabId}] ${elapsed(tabId)} tool_result: id=${block.tool_use_id} err=${block.is_error ?? false} len=${preview?.length ?? 0}`,
            );
          }
        }
      }
      if (msg.type === "result") {
        log.info(
          `[${tabId}] ${elapsed(tabId)} result cost=$${msg.cost_usd} api=${msg.duration_api_ms}ms total=${msg.duration_ms}ms`,
        );
        if (
          msg.is_error &&
          msg.subtype !== "cancelled" &&
          typeof msg.result === "string" &&
          msg.result.trim()
        ) {
          setUserVisibleError(tabId, msg.result.trim());
        }
      }

      // Extract session_id from system:init
      if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
        chatStore._setSessionId(tabId, msg.session_id);
      }

      // Detect rate limit events and surface to user — never append to messages
      if ((msg as any).type === "rate_limit_event") {
        const info = (msg as any).rate_limit_info;
        if (info) {
          const resetsAt = info.resetsAt
            ? new Date(info.resetsAt * 1000).toLocaleTimeString()
            : "unknown";
          log.warn(
            `[${tabId}] rate_limit: status=${info.status} type=${info.rateLimitType} resets=${resetsAt} overage=${info.overageStatus}`,
          );
          if (info.status !== "allowed") {
            chatStore._setError(
              tabId,
              `Rate limited (${info.rateLimitType}). Resets at ${resetsAt}`,
            );
          }
        }
        return; // rate_limit_event is informational — do not append to messages
      }

      // Track tool_use blocks for file change detection
      const tabToolUses = pendingToolUsesRef.current.get(tabId) ?? new Map();
      if (msg.type === "assistant" && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === "tool_use" && block.id && block.name) {
            tabToolUses.set(block.id, {
              name: block.name,
              input: block.input,
            });
          }
        }
        pendingToolUsesRef.current.set(tabId, tabToolUses);
      }

      // Detect file modifications from tool_results → register as proposed changes
      if (msg.type === "user" && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === "tool_result" && block.tool_use_id) {
            const toolUse = tabToolUses.get(block.tool_use_id);
            if (
              toolUse &&
              !block.is_error &&
              /^(Write|write|Edit|edit|MultiEdit|multiedit)$/.test(toolUse.name)
            ) {
              const fp = toolUse.input?.file_path || toolUse.input?.path;
              if (fp) {
                registerProposedChange(fp, block.tool_use_id!, toolUse.name);
              }
            }
          }
        }
      }

      // Skip duplicate user messages we already added locally
      if (
        msg.type === "user" &&
        msg.message?.content?.length === 1 &&
        msg.message.content[0].type === "text"
      ) {
        return;
      }

      chatStore._appendMessage(tabId, msg);

      // The Claude CLI cannot ask in print mode, so that child is cancelled
      // and the card is answered on the next resume. A Manvi turn stays up:
      // the answer goes back on the approve pipe.
      if (msg.type === "assistant" && msg.message?.content) {
        const hasUiPauseTool = msg.message.content.some(
          (b: any) =>
            b.type === "tool_use" &&
            (b.name === "AskUserQuestion" || b.name === "ExitPlanMode"),
        );
        if (hasUiPauseTool && claudeCliOwnsTurn(tabId)) {
          log.info(
            `[${tabId}] ${elapsed(tabId)} UI-pause tool detected - cancelling process for user input`,
          );
          cancelledForAskRef.current.set(tabId, true);
          invoke("cancel_claude_execution", { tabId }).catch(() => {});
        }
      }
    }

    async function handleComplete(payload: ClaudeCompletePayload) {
      const { tab_id: tabId, success } = payload;
      const count = msgCountRef.current.get(tabId) ?? 0;

      log.info(
        `[${tabId}] complete success=${success} (${count} messages) cancelledForAsk=${cancelledForAskRef.current.get(tabId) ?? false}`,
      );
      const chatStore = useClaudeChatStore.getState();
      // The turn produced a completion — the idle watchdog is no longer needed.
      chatStore._clearStreamWatchdog(tabId);

      // Guard against duplicate complete events
      const tab = chatStore.tabs.find((t) => t.id === tabId);
      if (!tab?.isStreaming) {
        log.warn(
          `[${tabId}] ignoring duplicate complete event (not streaming)`,
        );
        return;
      }

      if (
        !success &&
        !tab.error &&
        !lastErrorRef.current.get(tabId) &&
        !cancelledForAskRef.current.get(tabId) &&
        !chatStore._cancelledTabs.has(tabId)
      ) {
        const isDirectProvider = directProviderTabRef.current.get(tabId);
        const agentBackend = useSettingsStore.getState().agentBackend;
        const chatLabels = getChatLabels(agentBackend);
        const manviClaude =
          agentBackend === "claude-code" && !claudeCliOwnsTurn(tabId);
        if (count === 0) {
          const isWindows = navigator.userAgent.includes("Windows");
          chatStore._setError(
            tabId,
            isDirectProvider
              ? "AI provider request failed to start. Check the provider API key, Base URL, model name, and model access."
              : manviClaude
                ? manviChatStartFailure()
                : backendUsesNativeRuntime(agentBackend)
                  ? chatLabels.processFailedStart
                  : isWindows
                    ? (chatLabels.processFailedStartWindows ??
                      chatLabels.processFailedStart)
                    : chatLabels.processFailedStart,
          );
        } else {
          chatStore._setError(
            tabId,
            isDirectProvider
              ? "AI provider request stopped unexpectedly. Check the provider API key, model access, Base URL, tool-call support, or rate limits."
              : manviClaude
                ? manviChatExitFailure()
                : chatLabels.processExited,
          );
        }
      }

      // Clean up per-tab state
      pendingToolUsesRef.current.delete(tabId);
      cancelledForAskRef.current.delete(tabId);
      lastErrorRef.current.delete(tabId);
      directProviderTabRef.current.delete(tabId);

      const completedSessionId = tab.sessionId;
      const userCancelled = chatStore._cancelledTabs.has(tabId);
      chatStore._stopStreaming(tabId, {
        reconcileTools: !success && !userCancelled,
        stopBackend: false,
        clearSemantic: false,
      });
      void completeSemanticTurn(
        tabId,
        useClaudeChatStore.getState().tabs.find((t) => t.id === tabId)
          ?.messages ?? tab.messages,
        success,
      );
      void cleanupTemporaryFiles(chatStore.consumeTemporaryFilePaths(tabId));

      const forceQueuedGuidance = tab.forceQueuedGuidanceOnComplete === true;
      if (forceQueuedGuidance) {
        const queuedGuidance = useClaudeChatStore
          .getState()
          .consumeQueuedGuidance(tabId, tab.forcedQueuedGuidanceId);
        if (queuedGuidance) {
          log.info(`[${tabId}] interrupting current run with queued guidance`);
          void useClaudeChatStore
            .getState()
            .sendPrompt(queuedGuidance.prompt, queuedGuidance.contextOverride, {
              tabId,
              preserveTabProvider: true,
            });
          return;
        }
      }

      // Snapshot after Claude edit
      const projectPath = useDocumentStore.getState().projectRoot;
      // The native agent has no CLI session JSONL — its session_id is just the
      // tab id — so skip CLI-only title generation (it would read a non-existent
      // session on every native turn and never produce a title).
      const agentBackend = useSettingsStore.getState().agentBackend;
      if (
        projectPath &&
        completedSessionId &&
        !completedSessionId.startsWith("manvi:") &&
        backendShowsSessionHistory(agentBackend)
      ) {
        void (async () => {
          try {
            const title = await invoke<string | null>(
              "generate_claude_session_title",
              {
                projectPath,
                sessionId: completedSessionId,
              },
            );
            if (title) {
              useClaudeChatStore
                .getState()
                ._setSessionTitle(completedSessionId, title);
            }
          } catch (err) {
            log.warn("failed to refresh completed session title", {
              error: String(err),
            });
          }
        })();
      }

      if (projectPath) {
        try {
          const snapshotLabel = getChatLabels(
            useSettingsStore.getState().agentBackend,
          ).snapshotAfterEdit;
          await useHistoryStore
            .getState()
            .createSnapshot(projectPath, snapshotLabel);
        } catch {
          // snapshot failure should not break the flow
        }
      }

      const docStore = useDocumentStore.getState();
      // The project folder may have vanished mid-run; a failed refresh must
      // not kill queued-guidance resumption or the auto-recompile below.
      try {
        await docStore.refreshFiles();
      } catch (err) {
        log.warn("failed to refresh files after completion", {
          error: String(err),
        });
      }

      const queuedGuidance = success
        ? useClaudeChatStore.getState().consumeQueuedGuidance(tabId)
        : null;
      if (queuedGuidance) {
        log.info(`[${tabId}] continuing with queued guidance`);
        void useClaudeChatStore
          .getState()
          .sendPrompt(queuedGuidance.prompt, queuedGuidance.contextOverride, {
            tabId,
            preserveTabProvider: true,
          });
        return;
      }

      // Auto-recompile after Claude finishes.
      //
      // Gated on the document generation rather than on which tools the turn
      // called: a pure Q&A turn leaves the generation untouched and needs no
      // build, while Manvi's own file-edit tools (devcouncil_write_file and
      // friends) are not matched by the chat tool-name classifier and would
      // otherwise skip the build their edits need.
      const { projectRoot, isCompiling: alreadyCompiling } =
        useDocumentStore.getState();
      if (projectRoot) {
        if (alreadyCompiling) {
          // The running build re-dispatches itself when it finishes.
          useDocumentStore.getState().setPendingRecompile(true);
          log.info("queued post-Claude recompile — already compiling");
        } else {
          await runCompile({ reason: "agent" });
        }
      }
    }

    // Set up listeners once and keep them alive for the component lifetime.
    // Each listener is added to listenersRef immediately after registration
    // to avoid a race condition where unmount happens mid-setup.
    let cancelled = false;
    activeMountCount += 1;
    (async () => {
      try {
        const unlistenOutput = await listen<ClaudeOutputPayload>(
          "claude-output",
          (event) => {
            if (!cancelled) handleStreamMessage(event.payload);
          },
        );
        if (cancelled) {
          unlistenOutput();
          return;
        }
        listenersRef.current.push(unlistenOutput);

        const unlistenComplete = await listen<ClaudeCompletePayload>(
          "claude-complete",
          (event) => {
            if (!cancelled)
              handleComplete(event.payload).catch((err) => {
                log.error("handleComplete failed", { error: String(err) });
              });
          },
        );
        if (cancelled) {
          unlistenComplete();
          return;
        }
        listenersRef.current.push(unlistenComplete);

        const unlistenError = await listen<ClaudeErrorPayload>(
          "claude-error",
          (event) => {
            if (!cancelled) {
              const { tab_id: tabId, data: payload } = event.payload;
              log.warn(`[${tabId}] stderr: ${payload}`);
              const chatStore = useClaudeChatStore.getState();
              const tab = chatStore.tabs.find((t) => t.id === tabId);
              if (
                payload.includes("Error") ||
                payload.includes("error") ||
                payload.includes("ECONNREFUSED") ||
                payload.includes("timeout")
              ) {
                log.error(`[${tabId}] CRITICAL: ${payload}`);
              }
              const isDirectProvider = directProviderTabRef.current.get(tabId);
              const providerMessage =
                isDirectProvider || providerErrorMessage(payload)
                  ? providerErrorMessage(payload) || payload.trim()
                  : null;
              if (providerMessage) {
                setUserVisibleError(tabId, providerMessage);
                if (tab?.isStreaming) {
                  chatStore._stopStreaming(tabId, {
                    error: providerMessage,
                    reconcileTools: true,
                    stopBackend: true,
                  });
                }
              }
              // Surface critical stderr messages to the user UI (only if no error is already set)
              if (
                !backendUsesNativeRuntime(
                  useSettingsStore.getState().agentBackend,
                ) &&
                (payload.includes("git-bash") ||
                  payload.includes("git bash") ||
                  payload.includes("bash.exe")) &&
                !tab?.error
              ) {
                const gitBashError =
                  "Claude Code requires git-bash on Windows. Please install Git for Windows or set the CLAUDE_CODE_GIT_BASH_PATH environment variable.";
                if (tab?.isStreaming) {
                  chatStore._stopStreaming(tabId, {
                    error: gitBashError,
                    reconcileTools: true,
                    stopBackend: true,
                  });
                } else {
                  chatStore._setError(tabId, gitBashError);
                }
              }
            }
          },
        );
        if (cancelled) {
          unlistenError();
          return;
        }
        listenersRef.current.push(unlistenError);

        listenersReady = true;
        flushWaiters(readyWaiters);
        flushWaiters(mountReadyWaiters);
      } catch (err) {
        log.error("Failed to register Claude event listeners", {
          error: String(err),
        });
        if (!cancelled) {
          flushWaiters(readyWaiters);
          flushWaiters(mountReadyWaiters);
        }
      }
    })();

    return () => {
      cancelled = true;
      activeMountCount = Math.max(0, activeMountCount - 1);
      if (activeMountCount === 0) {
        listenersReady = false;
        flushWaiters(readyWaiters);
      }
      unsubscribeTabs();
      for (const unlisten of listenersRef.current) {
        unlisten();
      }
      listenersRef.current = [];
    };
  }, []); // mount-only
}
