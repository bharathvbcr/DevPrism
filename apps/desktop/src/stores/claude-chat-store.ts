import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { useDocumentStore } from "./document-store";
import { useHistoryStore } from "./history-store";
import { useClaudeSetupStore } from "./claude-setup-store";
import { useSettingsStore } from "./settings-store";
import { aiComplete, aiEmbed, canUseAiAssist } from "@/lib/ai-assist";
import {
  prepareChatSemanticInference,
  resolveSemanticConfig,
} from "@/lib/semantic-layer";
import {
  syncSemanticLayerConfig,
  trackSemanticTurn,
  clearSemanticTurn,
} from "@/lib/semantic-layer-bridge";
import { getChatLabels } from "@/lib/chat-labels";
import {
  type AgentBackend,
  backendUsesNativeRuntime,
  CURSOR_CLI_PROVIDER_ID,
  GROQ_DEFAULT_MODEL,
  GROQ_PROVIDER_BASE,
  isGroqBaseUrl,
  isNativeApiBackend,
  isNativeGroqBackend,
  isNativeOllamaBackend,
  isNativeOpenAiCompatBackend,
  isOllamaBaseUrl,
} from "@/lib/agent-backend";
import { createLogger } from "@/lib/debug/logger";
import { recordPersonalizationEvent } from "@/lib/personalization";
import { buildCompileStateContext } from "@/lib/latex-compiler";
import { buildBibliographyContext } from "@/lib/bibliography-context";
import { resolveNativeChatOnlyFlag } from "@/lib/native-chat-mode";
import { openChatDrawer } from "@/lib/chat-drawer-events";
import { usePersonalizationStore } from "./personalization-store";

const log = createLogger("claude");
export const CLAUDE_CODE_PROVIDER_ID = "__claude-code__";
export { CURSOR_CLI_PROVIDER_ID };

/** Picker alias or catalogue id → the id Manvi's price table knows. */
export function claudeCatalogueId(model: string): string {
  switch (model) {
    case "opus":
    case "claude-opus-5-5":
      return "claude-opus-5-5";
    case "sonnet":
    case "claude-sonnet-5-5":
      return "claude-sonnet-5-5";
    case "haiku":
    case "claude-haiku-5-5":
      return "claude-haiku-5-5";
    default:
      return model;
  }
}

/**
 * Claude Code session files on disk belong to the OpenAI-compatible diversion.
 * Manvi turns keep their id in memory and must not load those files.
 */
export function claudeCodeSessionListEnabled(
  backend: string,
  providerCredentialId: string | null | undefined,
): boolean {
  return (
    backend === "claude-code" &&
    !!providerCredentialId &&
    providerCredentialId !== CLAUDE_CODE_PROVIDER_ID
  );
}
export const SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY =
  "claude-prism:selected-provider-credential-id";

function providerSelectionStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function loadSelectedProviderCredentialId(): string | null {
  const value = providerSelectionStorage()?.getItem(
    SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY,
  );
  const trimmed = value?.trim();
  return trimmed || null;
}

function persistSelectedProviderCredentialId(credentialId: string | null) {
  const storage = providerSelectionStorage();
  if (!storage) return;
  if (credentialId?.trim()) {
    storage.setItem(
      SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY,
      credentialId.trim(),
    );
  } else {
    storage.removeItem(SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY);
  }
}

const MANVI_RESUME_PREFIX = "devprism:manvi-resume:";

/** Tabs created by New Chat must not pick up the project's last Manvi id. */
const suppressManviResume = new Set<string>();

function manviResumeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function manviResumeKey(projectPath: string): string {
  return `${MANVI_RESUME_PREFIX}${projectPath}`;
}

export function loadManviResume(
  projectPath: string | null | undefined,
): string | null {
  if (!projectPath) return null;
  try {
    const value = manviResumeStorage()?.getItem(manviResumeKey(projectPath));
    const trimmed = value?.trim();
    return trimmed?.startsWith("manvi:") ? trimmed : null;
  } catch {
    return null;
  }
}

function persistManviResume(
  projectPath: string | null | undefined,
  sessionId: string,
) {
  if (!projectPath || !sessionId.startsWith("manvi:")) return;
  try {
    manviResumeStorage()?.setItem(manviResumeKey(projectPath), sessionId);
  } catch {
    // Storage can be disabled. The in-memory id still drives this window.
  }
}

export function clearManviResume(projectPath: string | null | undefined) {
  if (!projectPath) return;
  try {
    manviResumeStorage()?.removeItem(manviResumeKey(projectPath));
  } catch {
    // Storage can be disabled. The suppress set still blocks this tab.
  }
}

/** Clears the New Chat suppress set. Tests call this between cases. */
export function resetManviResumeForTests() {
  suppressManviResume.clear();
}

function manviSessionForTurn(
  projectPath: string,
  resumeSessionId: string | null,
  tabId: string,
  allowStored: boolean,
): string | null {
  if (resumeSessionId?.startsWith("manvi:")) return resumeSessionId;
  if (resumeSessionId) return null;
  if (!allowStored || suppressManviResume.has(tabId)) return null;
  return loadManviResume(projectPath);
}

/** Convert a character offset to 1-based line:col */
export function offsetToLineCol(
  content: string,
  offset: number,
): { line: number; col: number } {
  const before = content.slice(0, offset);
  const lines = before.split("\n");
  return { line: lines.length, col: lines[lines.length - 1].length + 1 };
}

// ─── Types ───

export interface ContentBlock {
  type: "text" | "tool_use" | "tool_result" | "thinking";
  // text block
  text?: string;
  // tool_use block
  id?: string;
  name?: string;
  input?: any;
  // tool_result block
  tool_use_id?: string;
  content?: any;
  is_error?: boolean;
  // thinking block
  thinking?: string;
  signature?: string;
}

export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  /** Present on the Claude path when prompt caching is active; these count
   * toward the context window even though input_tokens excludes them. */
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export interface ClaudeStreamMessage {
  type: "system" | "assistant" | "user" | "result";
  subtype?: string;
  /** Native-agent context compaction: tool results / attachments removed. */
  contextDropped?: string[];
  session_id?: string;
  model?: string;
  cwd?: string;
  tools?: string[];
  message?: {
    content?: ContentBlock[];
    usage?: ClaudeUsage;
  };
  usage?: ClaudeUsage;
  cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  result?: string;
  is_error?: boolean;
  num_turns?: number;
}

// ─── Tab Types ───

export interface TabDraft {
  input: string;
  pinnedContexts: {
    label: string;
    filePath: string;
    selectedText: string;
    imageDataUrl?: string;
    isTemporary?: boolean;
  }[];
}

export interface PromptContextOverride {
  label: string;
  filePath: string;
  selectedText: string;
  temporaryFilePaths?: string[];
}

export interface QueuedGuidance {
  id: string;
  prompt: string;
  contextOverride?: PromptContextOverride;
  createdAt: number;
  displayedInChat?: boolean;
}

export interface TabMeta {
  id: string;
  title: string;
  projectPath: string | null;
  sessionId: string | null;
  /** Provider currently selected in the tab UI. */
  providerKey: string | null;
  /** Provider that last executed this session, used for safe resume/switching. */
  sessionProviderKey: string | null;
  isStreaming: boolean;
  streamingStartedAt: number | null;
  /** Last heartbeat phase while streaming (tool, chat, ask_user, …). */
  streamingPhase: string | null;
  error: string | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  draft: TabDraft;
  queuedGuidance?: QueuedGuidance[];
  forceQueuedGuidanceOnComplete?: boolean;
  forcedQueuedGuidanceId?: string | null;
  pendingTemporaryFilePaths?: string[];
  /** True while resumeSession is loading this tab's history from disk. */
  historyLoading?: boolean;
}

/** Backwards-compatible alias combining metadata and messages. */
export type TabState = TabMeta & {
  messages: ClaudeStreamMessage[];
};

/** Metadata fields that are projected from the active tab to top-level state */
const TAB_META_FIELDS = [
  "sessionId",
  "isStreaming",
  "streamingStartedAt",
  "streamingPhase",
  "error",
  "totalInputTokens",
  "totalOutputTokens",
] as const;

export const EMPTY_MESSAGES: ClaudeStreamMessage[] = [];

export function makeDefaultTabMeta(
  id: string,
  projectPath: string | null = null,
): TabMeta {
  const selectedCredentialId =
    loadSelectedProviderCredentialId() ?? CLAUDE_CODE_PROVIDER_ID;
  return {
    id,
    title: "New Chat",
    projectPath,
    sessionId: null,
    providerKey: providerKeyForSelectedCredential(selectedCredentialId),
    sessionProviderKey: null,
    isStreaming: false,
    streamingStartedAt: null,
    streamingPhase: null,
    error: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    draft: { input: "", pinnedContexts: [] },
    queuedGuidance: [],
    forceQueuedGuidanceOnComplete: false,
    forcedQueuedGuidanceId: null,
    pendingTemporaryFilePaths: [],
  };
}

function providerSessionKey(providerCredentialId: string | null): string {
  return providerCredentialId
    ? `openai-compatible:${providerCredentialId}`
    : CLAUDE_CODE_PROVIDER_ID;
}

function providerKeyForSelectedCredential(credentialId: string | null): string {
  return credentialId && credentialId !== CLAUDE_CODE_PROVIDER_ID
    ? providerSessionKey(credentialId)
    : CLAUDE_CODE_PROVIDER_ID;
}

function providerCredentialIdFromSessionKey(
  providerKey: string | null,
): string | null | undefined {
  if (!providerKey) return undefined;
  if (providerKey === CLAUDE_CODE_PROVIDER_ID) return CLAUDE_CODE_PROVIDER_ID;
  const prefix = "openai-compatible:";
  return providerKey.startsWith(prefix)
    ? providerKey.slice(prefix.length)
    : undefined;
}

function selectedCredentialForProviderKey(providerKey: string | null) {
  const credentialId = providerCredentialIdFromSessionKey(providerKey);
  return credentialId === undefined ? null : credentialId;
}

function inferProviderKeyFromHistory(history: any[]): string | null {
  const init = history.find(
    (entry) => entry?.type === "system" && entry?.subtype === "init",
  );
  if (!init) return null;

  if (
    init.provider === "openai-compatible" &&
    typeof init.provider_credential_id === "string" &&
    init.provider_credential_id.trim()
  ) {
    return providerSessionKey(init.provider_credential_id.trim());
  }

  const model = typeof init.model === "string" ? init.model : "";
  if (model.toLowerCase().startsWith("claude")) {
    return CLAUDE_CODE_PROVIDER_ID;
  }

  const matchingCredential = useClaudeSetupStore
    .getState()
    .openAiCredentials.find((credential) => credential.model === model);
  return matchingCredential ? providerSessionKey(matchingCredential.id) : null;
}

function usageFromMessage(msg: ClaudeStreamMessage): {
  input_tokens: number;
  output_tokens: number;
} {
  const usage = msg.usage || msg.message?.usage;
  return {
    input_tokens: usage?.input_tokens || 0,
    output_tokens: usage?.output_tokens || 0,
  };
}

function usageTotalsForMessages(messages: ClaudeStreamMessage[]): {
  inputTokens: number;
  outputTokens: number;
} {
  return messages.reduce(
    (totals, msg) => {
      const usage = usageFromMessage(msg);
      totals.inputTokens += usage.input_tokens;
      totals.outputTokens += usage.output_tokens;
      return totals;
    },
    { inputTokens: 0, outputTokens: 0 },
  );
}

function stringifyBlockContent(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function messageContentText(message: ClaudeStreamMessage): string {
  const rawContent = (message.message as any)?.content;
  if (typeof rawContent === "string") return rawContent.trim();

  const blocks = rawContent ?? [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && block.text?.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === "tool_use") {
      const input = block.input ? stringifyBlockContent(block.input) : "";
      parts.push(
        `[tool_use: ${block.name ?? "unknown"}${input ? ` ${input}` : ""}]`,
      );
    } else if (block.type === "tool_result") {
      const content = stringifyBlockContent(block.content ?? "");
      parts.push(`[tool_result${block.is_error ? " error" : ""}: ${content}]`);
    }
  }
  return parts.join("\n").trim();
}

function displayTextForStoredUserPrompt(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!/^\[(?:Currently open file|File): [^\]\n]*\]/.test(normalized)) {
    return text;
  }

  const contextEnd = normalized.lastIndexOf("]\n\n");
  if (contextEnd < 0) return text;

  const contextText = normalized.slice(0, contextEnd + 1);
  const body = normalized.slice(contextEnd + 3);
  const selectionMatch = contextText.match(/(?:^|\n)\[Selection: ([^\]\n]+)\]/);
  const contextLabel = selectionMatch?.[1]?.trim();

  if (!contextLabel) return body;
  return body.trim() ? `${contextLabel}\n${body}` : contextLabel;
}

function sanitizeStoredUserMessageForDisplay(
  message: ClaudeStreamMessage,
): ClaudeStreamMessage {
  if (message.type !== "user") return message;

  const rawContent = (message.message as any)?.content;
  if (typeof rawContent === "string") {
    const displayText = displayTextForStoredUserPrompt(rawContent);
    return displayText === rawContent
      ? message
      : {
          ...message,
          message: { ...message.message, content: displayText as any },
        };
  }

  if (!Array.isArray(rawContent)) return message;

  let changed = false;
  const content = rawContent.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") {
      return block;
    }

    const displayText = displayTextForStoredUserPrompt(block.text);
    if (displayText === block.text) return block;

    changed = true;
    return { ...block, text: displayText };
  });

  return changed
    ? { ...message, message: { ...message.message, content } }
    : message;
}

function buildProviderSwitchContext(
  messages: ClaudeStreamMessage[],
  maxChars = 18000,
): string | null {
  const entries = messages
    .filter((msg) => msg.type === "user" || msg.type === "assistant")
    .map((msg) => {
      const text = messageContentText(msg);
      if (!text) return null;
      return `${msg.type === "user" ? "User" : "Assistant"}:\n${text}`;
    })
    .filter((entry): entry is string => !!entry);

  if (entries.length === 0) return null;

  const selected: string[] = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const next = entries[i];
    if (selected.length > 0 && total + next.length > maxChars) break;
    selected.unshift(next);
    total += next.length;
  }

  return [
    "[Provider switch context]",
    "The conversation below happened earlier in this same DevPrism chat before switching model providers.",
    "Use it as prior context. Do not repeat it; answer only the user's latest request after this block.",
    "",
    selected.join("\n\n"),
    "[End provider switch context]",
  ].join("\n");
}

let tabCounter = 0;
function nextTabId(): string {
  return `tab-${++tabCounter}`;
}

/** Fresh tab messages for provider-switch/native seeding: re-read so messages
 * appended during sendPrompt's prep awaits are included, while the just-added
 * user prompt itself stays out of the "[prior context]" block. */
function priorTurnMessages(
  state: { committedMessagesByTabId: Record<string, ClaudeStreamMessage[]> },
  tabId: string,
  currentUserMessage: ClaudeStreamMessage,
): ClaudeStreamMessage[] {
  const messages = state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
  const last = messages[messages.length - 1];
  return last === currentUserMessage ? messages.slice(0, -1) : messages;
}

// Tabs whose native (Ollama) runtime already holds conversation memory. Used to
// seed the FIRST native turn of a tab with the visible chat history (so resuming
// a CLI session or switching into native mode doesn't lose prior context — the
// native runtime keeps its own per-tab memory, empty until the first native turn).
// Reset wherever that memory is cleared (clear_native_session / resume).
const nativeSeededTabs = new Set<string>();

function nextGuidanceId(): string {
  return `guidance-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function truncateChatTitle(text: string, maxChars = 80): string {
  return text.length > maxChars
    ? `${text.slice(0, Math.max(0, maxChars - 3))}...`
    : text;
}

function normalizeChatTitleWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function isNoiseChatTitleLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("template:") ||
    lower.startsWith("file:") ||
    lower.startsWith("reference files") ||
    lower === "what i want to create" ||
    lower.startsWith("(extracted text") ||
    lower.startsWith("attachments/") ||
    lower.startsWith("the file currently contains") ||
    (lower.startsWith("new ") && lower.includes(" project"))
  );
}

function extractMarkedRequestBody(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const markerIndex = lines.findIndex(
    (line) => line.trim().toLowerCase() === "what i want to create",
  );
  if (markerIndex < 0) return null;

  const selected: string[] = [];
  for (const line of lines.slice(markerIndex + 1)) {
    const trimmed = line.trim();
    if (trimmed.toLowerCase() === "reference files") break;
    if (isNoiseChatTitleLine(trimmed)) continue;
    selected.push(trimmed);
    if (selected.join(" ").length >= 120) break;
  }

  const body = normalizeChatTitleWhitespace(selected.join(" "));
  return body || null;
}

function firstMeaningfulTitleLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    if (!isNoiseChatTitleLine(line)) {
      const normalized = normalizeChatTitleWhitespace(line);
      if (normalized) return normalized;
    }
  }
  return null;
}

function summarizeChatTitle(prompt: string): string | undefined {
  const clean = prompt.includes("]\n\n")
    ? prompt.slice(prompt.lastIndexOf("]\n\n") + 3)
    : prompt;
  if (
    clean.startsWith("<ide_") ||
    clean.startsWith("<system-reminder>") ||
    clean.startsWith("<command-name>") ||
    clean.startsWith("<local-command-stdout>")
  ) {
    return undefined;
  }

  const source =
    extractMarkedRequestBody(clean) ?? firstMeaningfulTitleLine(clean);
  if (!source) return undefined;

  const normalized = normalizeChatTitleWhitespace(source);
  const lower = normalized.toLowerCase();
  const researchPrefix = [
    "a research paper for ",
    "research paper for ",
    "a research paper on ",
    "research paper on ",
    "a research paper about ",
    "research paper about ",
  ].find((prefix) => lower.startsWith(prefix));

  if (researchPrefix) {
    const topic = normalized.slice(researchPrefix.length).trim();
    return topic
      ? `Research Paper: ${truncateChatTitle(topic, 56)}`
      : "Research Paper";
  }

  return truncateChatTitle(normalized);
}

function titleForMessages(messages: ClaudeStreamMessage[]): string | undefined {
  const firstUser = messages.find((message) => message.type === "user");
  if (!firstUser) return undefined;
  return summarizeChatTitle(messageContentText(firstUser));
}

// Tabs whose AI title refinement has already been attempted, so the best-effort
// refinement fires at most once per session and can never enter a render loop.
const aiTitleRefinedTabs = new Set<string>();

/** Strip wrapping quotes / trailing punctuation and clamp to <= 5 words. */
function sanitizeAiChatTitle(raw: string): string | undefined {
  let title = normalizeChatTitleWhitespace(raw);
  // The model may answer on several lines or prefix with "Title:"; take the
  // first meaningful line and drop a leading label.
  title = title.split("\n")[0]?.trim() ?? title;
  title = title.replace(/^title\s*[:\-–]\s*/i, "").trim();
  title = title.replace(/^["'“”‘’`]+|["'“”‘’`.]+$/g, "").trim();
  if (!title) return undefined;
  const words = title.split(/\s+/);
  if (words.length > 5) title = words.slice(0, 5).join(" ");
  return title ? truncateChatTitle(title, 56) : undefined;
}

/**
 * Best-effort AI refinement of a chat tab's title. Fires once per tab, only
 * when the tab still carries the synchronous heuristic title derived from the
 * opening message (so a user-edited title is never overwritten), and degrades
 * silently on any failure. Passive/background — must never throw into callers.
 */
async function maybeRefineChatTitleWithAi(tabId: string): Promise<void> {
  if (aiTitleRefinedTabs.has(tabId)) return;
  if (!useSettingsStore.getState().aiAutoTitles || !canUseAiAssist()) return;

  const state = useClaudeChatStore.getState();
  const tab = state.tabMetaById[tabId];
  if (!tab) return;

  const messages = state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
  const firstUser = messages.find((m) => m.type === "user");
  if (!firstUser) return;
  // Only refine once there is an assistant reply to learn the topic from.
  const firstAssistant = messages.find((m) => m.type === "assistant");
  if (!firstAssistant) return;

  const userText = messageContentText(firstUser).trim();
  if (!userText) return;

  // The exact synchronous heuristic this tab would have been titled with. We
  // only replace that — never a title the user manually edited, and never a
  // title that already diverged (e.g. resumed/renamed sessions).
  const heuristicTitle = summarizeChatTitle(userText);
  const currentTitle = tab.title.trim();
  const replaceableDefault = currentTitle === "New Chat" || currentTitle === "";
  if (!replaceableDefault && currentTitle !== (heuristicTitle ?? "").trim()) {
    return;
  }

  // Mark as attempted up front so concurrent appends can't double-fire.
  aiTitleRefinedTabs.add(tabId);

  try {
    const assistantText = messageContentText(firstAssistant).trim();
    const promptParts = [`User's first message:\n${userText.slice(0, 1500)}`];
    if (assistantText) {
      promptParts.push(`Assistant's reply:\n${assistantText.slice(0, 1500)}`);
    }
    const aiTitle = await aiComplete({
      system:
        "Give a 3-5 word title for this chat. Title only, no quotes, no punctuation.",
      prompt: promptParts.join("\n\n"),
      temperature: 0.3,
    });
    const refined = sanitizeAiChatTitle(aiTitle);
    if (!refined) return;

    // Re-check at write time: the user may have renamed in the meantime, or a
    // new message may have changed the heuristic. Only overwrite a still-default
    // / still-heuristic title for this exact tab.
    set_TitleIfStillHeuristic(tabId, heuristicTitle, refined);
  } catch {
    // Passive background refinement — fail silently, keep the heuristic title.
  }
}

/**
 * Commit the AI title only if the tab still holds the default or the original
 * heuristic title (guards against a race with a manual rename).
 */
function set_TitleIfStillHeuristic(
  tabId: string,
  heuristicTitle: string | undefined,
  refined: string,
): void {
  useClaudeChatStore.setState((state) => {
    const tab = state.tabMetaById[tabId];
    if (!tab) return {};
    const current = tab.title.trim();
    const stillDefault = current === "New Chat" || current === "";
    const stillHeuristic = current === (heuristicTitle ?? "").trim();
    if (!stillDefault && !stillHeuristic) return {};
    if (current === refined) return {};
    return applyTabMetaUpdate(state, tabId, { title: refined });
  });
}

/**
 * Update a specific tab's metadata in `tabMetaById` and, if that tab is the
 * active tab, project the changed metadata fields to top-level state.
 * Returns `{}` when no field actually changed so subscribers are never notified
 * on no-op writes.
 */
function applyTabMetaUpdate(
  state: ClaudeChatState,
  tabId: string,
  updates: Partial<TabMeta>,
): Partial<ClaudeChatState> {
  const existing = state.tabMetaById[tabId];
  if (!existing) return {};

  let changed = false;
  for (const key of Object.keys(updates) as (keyof TabMeta)[]) {
    if (!Object.is(existing[key], updates[key])) {
      changed = true;
      break;
    }
  }
  if (!changed) return {};

  const nextTab: TabMeta = { ...existing, ...updates };
  const result: Partial<ClaudeChatState> = {
    tabMetaById: {
      ...state.tabMetaById,
      [tabId]: nextTab,
    },
  };
  if (tabId === state.activeTabId) {
    for (const key of TAB_META_FIELDS) {
      if (key in updates) {
        (result as any)[key] = (updates as any)[key];
      }
    }
  }
  return result;
}

/**
 * Update a specific tab's committed messages in `committedMessagesByTabId` and,
 * if that tab is the active tab, also project `messages` to top-level state.
 */
function applyCommittedMessagesUpdate(
  state: ClaudeChatState,
  tabId: string,
  messages: ClaudeStreamMessage[],
): Partial<ClaudeChatState> {
  const result: Partial<ClaudeChatState> = {
    committedMessagesByTabId: {
      ...state.committedMessagesByTabId,
      [tabId]: messages,
    },
  };
  if (tabId === state.activeTabId) {
    result.messages = messages;
  }
  return result;
}

// ─── State Interface ───

function mergeStreamingContent(
  existing: ContentBlock[],
  incoming: ContentBlock[],
): ContentBlock[] {
  let merged = [...existing];
  for (const block of incoming) {
    if (block.type === "text" && block.text) {
      const idx = merged.findIndex((item) => item.type === "text");
      if (idx >= 0) {
        merged = merged.map((item, itemIdx) =>
          itemIdx === idx
            ? { ...item, text: `${item.text ?? ""}${block.text}` }
            : item,
        );
      } else {
        merged.push(block);
      }
    } else if (block.type === "thinking" && block.thinking) {
      const idx = merged.findIndex((item) => item.type === "thinking");
      if (idx >= 0) {
        merged = merged.map((item, itemIdx) =>
          itemIdx === idx
            ? { ...item, thinking: `${item.thinking ?? ""}${block.thinking}` }
            : item,
        );
      } else {
        merged.unshift(block);
      }
    } else {
      merged.push(block);
    }
  }
  return merged;
}

const DEFAULT_TAB_ID = nextTabId();

interface ClaudeChatState {
  // ── Projected fields (from active tab — read by consumers) ──
  messages: ClaudeStreamMessage[];
  sessionId: string | null;
  isStreaming: boolean;
  streamingStartedAt: number | null;
  streamingPhase: string | null;
  error: string | null;
  totalInputTokens: number;
  totalOutputTokens: number;

  // ── Normalized tab state ──
  tabOrder: string[];
  tabMetaById: Record<string, TabMeta>;
  committedMessagesByTabId: Record<string, ClaudeStreamMessage[]>;
  activeStreamByTabId: Record<string, ClaudeStreamMessage | null>;
  activeTabId: string;
  activeProjectPath: string | null;

  /** Deferred prompt to send once the workspace is ready (set by project wizard) */
  pendingInitialPrompt: string | null;
  setPendingInitialPrompt: (prompt: string | null) => void;
  consumePendingInitialPrompt: () => string | null;

  /** Pending attachments from external sources (e.g. PDF capture) */
  pendingAttachments: {
    label: string;
    filePath: string;
    selectedText: string;
    imageDataUrl?: string;
  }[];
  addPendingAttachment: (attachment: {
    label: string;
    filePath: string;
    selectedText: string;
    imageDataUrl?: string;
  }) => void;
  consumePendingAttachments: () => {
    label: string;
    filePath: string;
    selectedText: string;
    imageDataUrl?: string;
  }[];

  /**
   * Text to seed into the composer from an external trigger (e.g. the
   * "Tailor with AI" action). Setting it opens the chat drawer and pre-fills
   * the prompt for the user to review and send.
   */
  pendingComposerInput: string | null;
  seedComposerInput: (text: string) => void;
  consumePendingComposerInput: () => string | null;
  /** Bumped to ask the composer to open the model picker (native Ollama UX). */
  modelPickerRequestId: number;
  requestModelPicker: () => void;
  pendingPinnedContextRemovalLabels: string[];
  requestPinnedContextRemoval: (labels: string[]) => void;
  consumePendingPinnedContextRemovals: () => string[];

  /** Currently selected model (passed per-prompt to the chat turn) */
  selectedModel: "sonnet" | "opus" | "haiku" | "opusplan";
  setSelectedModel: (model: "sonnet" | "opus" | "haiku" | "opusplan") => void;
  selectedProviderCredentialId: string | null;
  setSelectedProviderCredentialId: (credentialId: string | null) => void;
  selectedProviderModels: Record<string, string>;
  setSelectedProviderModel: (credentialId: string, model: string) => void;

  /** Effort level for Opus 4.6 adaptive reasoning */
  effortLevel: "low" | "medium" | "high";
  setEffortLevel: (level: "low" | "medium" | "high") => void;

  // Actions
  sendPrompt: (
    userPrompt: string,
    contextOverride?: PromptContextOverride,
    options?: { tabId?: string; preserveTabProvider?: boolean },
  ) => Promise<void>;
  queueGuidance: (
    tabId: string,
    prompt: string,
    contextOverride?: PromptContextOverride,
  ) => void;
  consumeQueuedGuidance: (
    tabId: string,
    guidanceId?: string | null,
  ) => QueuedGuidance | null;
  displayQueuedGuidanceInChat: (
    tabId: string,
    guidanceId?: string | null,
  ) => string | null;
  removeQueuedGuidance: (tabId: string, guidanceId: string) => void;
  clearQueuedGuidance: (tabId: string) => void;
  consumeTemporaryFilePaths: (tabId: string) => string[];
  forceQueuedGuidanceNow: (tabId: string, guidanceId?: string) => Promise<void>;
  cancelExecution: (tabId?: string) => Promise<void>;
  /**
   * Re-run the conversation from a prior user message: truncate the active tab
   * to just before `messageIndex`, then resend that message's text (optionally
   * replaced by `newText` for edit-and-resend / regenerate).
   */
  resendFromMessage: (messageIndex: number, newText?: string) => Promise<void>;
  /** Re-send the last user message after a stream error (no duplicate bubble). */
  retryLastPrompt: (tabId?: string) => Promise<void>;
  clearMessages: () => void;
  newSession: () => void;
  resetForProject: (projectPath: string | null) => void;
  resumeSession: (sessionId: string, title?: string) => Promise<void>;

  // Tab actions
  createTab: () => string;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  saveDraft: (tabId: string, draft: TabDraft) => void;

  /** True when any tab is streaming */
  anyStreaming: () => boolean;

  // Internal actions (called by event hook, routed by tabId)
  _appendMessage: (tabId: string, msg: ClaudeStreamMessage) => void;
  _setSessionId: (tabId: string, id: string) => void;
  _setSessionTitle: (sessionId: string, title: string) => void;
  _setStreaming: (tabId: string, streaming: boolean) => void;
  _setError: (tabId: string, error: string | null) => void;
  /** Arm the bootstrap watchdog when a turn starts (before the first event). */
  _beginStreamWatchdog: (tabId: string) => void;
  /** Reset the idle watchdog after streaming activity (tokens, tools, heartbeats). */
  _noteStreamActivity: (tabId: string, phase?: string | null) => void;
  /** Internal: schedule bootstrap or idle stream stall detection. */
  _armStreamWatchdogInternal: (
    tabId: string,
    mode: "bootstrap" | "idle",
  ) => void;
  /** Clear a tab's stream watchdog timers and activity tracking. */
  _clearStreamWatchdog: (tabId: string) => void;
  /** Stop streaming, reconcile dangling tool spinners, and optionally kill the backend. */
  _stopStreaming: (
    tabId: string,
    options?: {
      error?: string | null;
      stopBackend?: boolean;
      reconcileTools?: boolean;
      /** When false, leave the semantic turn for completeSemanticTurn (normal complete path). */
      clearSemantic?: boolean;
    },
  ) => void;
  /** Tabs the user explicitly stopped, so an unexpected stream end on THAT tab
   * isn't misclassified as a crash. Keyed per-tab because multiple tabs stream
   * concurrently (a store-level boolean cross-contaminated them). */
  _cancelledTabs: Set<string>;
}

// ─── Store ───

const cancelledWith = (tabs: Set<string>, id: string) => new Set(tabs).add(id);
const cancelledWithout = (tabs: Set<string>, id: string) => {
  const next = new Set(tabs);
  next.delete(id);
  return next;
};

// Stream watchdog: recover tabs when the backend goes silent without completing.
// Bootstrap covers model load + pre-invoke work before the first event; idle covers
// gaps between events once a turn is underway. Backend heartbeats during long tool
// runs and AskUser waits reset the idle timer so false positives are rare.
export const STREAM_STALLED_ERROR =
  "Your message was received, but the AI produced no output for several minutes. Send again or start a new chat.";

export const STREAM_BOOTSTRAP_MS = 300_000;
export const STREAM_IDLE_MS = 180_000;
/** Longer idle budget while tool_use blocks await results (CLI path has no heartbeats). */
export const STREAM_TOOL_IDLE_MS = 600_000;
const streamWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();
const streamWatchdogDeadlines = new Map<string, number>();
const streamWatchdogTimerTarget = new Map<string, number>();
const streamWatchdogMode = new Map<string, "bootstrap" | "idle">();
const streamHasActivity = new Set<string>();
const streamLastActivityAt = new Map<string, number>();
const pendingToolUseIdsByTab = new Map<string, Set<string>>();
const pendingToolsSyncedRefByTab = new Map<string, ClaudeStreamMessage[]>();
const PREP_HEARTBEAT_MS = 30_000;

function updatePendingToolsForMessage(
  tabId: string,
  msg: ClaudeStreamMessage,
  nextCommittedRef: ClaudeStreamMessage[],
): void {
  let set = pendingToolUseIdsByTab.get(tabId);
  if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
    for (const block of msg.message.content) {
      if (block.type === "tool_use" && block.id) {
        if (!set) {
          set = new Set();
          pendingToolUseIdsByTab.set(tabId, set);
        }
        set.add(block.id);
      }
    }
  }
  if (msg.type === "user" && Array.isArray(msg.message?.content) && set) {
    for (const block of msg.message.content) {
      if (block.type === "tool_result" && block.tool_use_id) {
        set.delete(block.tool_use_id);
      }
    }
  }
  pendingToolsSyncedRefByTab.set(tabId, nextCommittedRef);
}

function resetPendingToolsForTab(
  tabId: string,
  committedRef?: ClaudeStreamMessage[],
): void {
  if (!committedRef || committedRef.length === 0) {
    pendingToolUseIdsByTab.delete(tabId);
    if (committedRef) {
      pendingToolsSyncedRefByTab.set(tabId, committedRef);
    } else {
      pendingToolsSyncedRefByTab.delete(tabId);
    }
    return;
  }
  pendingToolUseIdsByTab.set(
    tabId,
    new Set(findPendingToolUseIds(committedRef)),
  );
  pendingToolsSyncedRefByTab.set(tabId, committedRef);
}

function getPendingToolUseIds(tabId: string): Set<string> {
  const committed =
    useClaudeChatStore.getState().committedMessagesByTabId[tabId] ??
    EMPTY_MESSAGES;
  if (pendingToolsSyncedRefByTab.get(tabId) !== committed) {
    resetPendingToolsForTab(tabId, committed);
  }
  return pendingToolUseIdsByTab.get(tabId) ?? new Set<string>();
}

/** Recover the raw user prompt from a displayed user message (strip context label). */
export function recoverPromptFromUserMessage(msg: ClaudeStreamMessage): string {
  const raw = msg.message?.content;
  const text = Array.isArray(raw)
    ? raw
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n")
    : typeof raw === "string"
      ? raw
      : "";
  const firstBreak = text.indexOf("\n");
  if (firstBreak > 0) {
    const firstLine = text.slice(0, firstBreak).trim();
    if (firstLine.startsWith("@") || firstLine.startsWith("~@")) {
      return text.slice(firstBreak + 1).trim();
    }
  }
  return text.trim();
}

function findLastUserMessageIndex(messages: ClaudeStreamMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== "user" || !msg.message?.content) continue;
    const blocks = msg.message.content;
    if (
      Array.isArray(blocks) &&
      blocks.every((b) => b.type === "tool_result")
    ) {
      continue;
    }
    return i;
  }
  return -1;
}

function findPendingToolUseIds(messages: ClaudeStreamMessage[]): string[] {
  const resultIds = new Set<string>();
  const toolUseIds: string[] = [];
  for (const msg of messages) {
    if (msg.type === "user" && msg.message?.content) {
      for (const block of msg.message.content) {
        if (block.type === "tool_result" && block.tool_use_id) {
          resultIds.add(block.tool_use_id);
        }
      }
    }
    if (msg.type === "assistant" && msg.message?.content) {
      for (const block of msg.message.content) {
        if (block.type === "tool_use" && block.id) {
          toolUseIds.push(block.id);
        }
      }
    }
  }
  return toolUseIds.filter((id) => !resultIds.has(id));
}

function tabUsesClaudeCli(tabId: string, backend: AgentBackend): boolean {
  if (backend !== "claude-code") return false;
  const tab = useClaudeChatStore.getState().tabMetaById[tabId];
  return claudeCodeSessionListEnabled(
    backend,
    providerCredentialIdFromSessionKey(tab?.providerKey ?? null) ?? null,
  );
}

/** Stop the one process that owns this tab. */
export async function stopStreamingTab(tabId: string): Promise<void> {
  await killStreamBackend(tabId, useSettingsStore.getState().agentBackend);
}

/**
 * True when this tab's chat child is the Claude CLI (the OpenAI-compatible
 * diversion). Manvi turns must keep running through an AskUser card.
 */
export function claudeCliOwnsTurn(tabId: string): boolean {
  return tabUsesClaudeCli(tabId, useSettingsStore.getState().agentBackend);
}

async function killStreamBackend(tabId: string, backend: AgentBackend) {
  try {
    if (backend === "cursor-cli") {
      await invoke("cancel_cursor_agent", { tabId });
    } else if (tabUsesClaudeCli(tabId, backend)) {
      await invoke("cancel_claude_execution", { tabId });
    } else {
      await invoke("stop_native_agent", { tabId });
    }
  } catch {
    // UI already moved to a stopped state; stale output is ignored.
  }
}

export const useClaudeChatStore = create<ClaudeChatState>()((set, get) => ({
  // Projected fields (initialized from default tab)
  messages: [],
  sessionId: null,
  isStreaming: false,
  streamingStartedAt: null,
  streamingPhase: null,
  error: null,
  _cancelledTabs: new Set(),
  totalInputTokens: 0,
  totalOutputTokens: 0,

  // Normalized tab state
  tabOrder: [DEFAULT_TAB_ID],
  tabMetaById: {
    [DEFAULT_TAB_ID]: makeDefaultTabMeta(DEFAULT_TAB_ID),
  },
  committedMessagesByTabId: {
    [DEFAULT_TAB_ID]: [],
  },
  activeStreamByTabId: {
    [DEFAULT_TAB_ID]: null,
  },
  activeTabId: DEFAULT_TAB_ID,
  activeProjectPath: null,

  selectedModel: "opus",
  setSelectedModel: (model) => set({ selectedModel: model }),
  selectedProviderCredentialId:
    loadSelectedProviderCredentialId() ?? CLAUDE_CODE_PROVIDER_ID,
  setSelectedProviderCredentialId: (credentialId) => {
    persistSelectedProviderCredentialId(credentialId);
    const providerKey = providerKeyForSelectedCredential(
      credentialId ?? CLAUDE_CODE_PROVIDER_ID,
    );
    set((state) => ({
      selectedProviderCredentialId: credentialId,
      ...applyTabMetaUpdate(state, state.activeTabId, { providerKey }),
    }));
  },
  selectedProviderModels: {},
  setSelectedProviderModel: (credentialId, model) =>
    set((state) => ({
      selectedProviderModels: {
        ...state.selectedProviderModels,
        [credentialId]: model,
      },
    })),

  effortLevel: "medium",
  setEffortLevel: (level) => set({ effortLevel: level }),

  pendingInitialPrompt: null,
  setPendingInitialPrompt: (prompt) => set({ pendingInitialPrompt: prompt }),
  consumePendingInitialPrompt: () => {
    const { pendingInitialPrompt } = get();
    if (pendingInitialPrompt) {
      set({ pendingInitialPrompt: null });
    }
    return pendingInitialPrompt;
  },

  pendingAttachments: [],
  addPendingAttachment: (attachment) => {
    set((state) => ({
      pendingAttachments: [...state.pendingAttachments, attachment],
    }));
  },
  consumePendingAttachments: () => {
    const { pendingAttachments } = get();
    if (pendingAttachments.length > 0) {
      set({ pendingAttachments: [] });
    }
    return pendingAttachments;
  },

  pendingComposerInput: null,
  seedComposerInput: (text) => set({ pendingComposerInput: text }),
  consumePendingComposerInput: () => {
    const { pendingComposerInput } = get();
    if (pendingComposerInput != null) set({ pendingComposerInput: null });
    return pendingComposerInput;
  },
  modelPickerRequestId: 0,
  requestModelPicker: () =>
    set((state) => ({
      modelPickerRequestId: state.modelPickerRequestId + 1,
    })),
  pendingPinnedContextRemovalLabels: [],
  requestPinnedContextRemoval: (labels) => {
    if (labels.length === 0) return;
    set((state) => ({
      pendingPinnedContextRemovalLabels: [
        ...state.pendingPinnedContextRemovalLabels,
        ...labels,
      ],
    }));
  },
  consumePendingPinnedContextRemovals: () => {
    const { pendingPinnedContextRemovalLabels } = get();
    if (pendingPinnedContextRemovalLabels.length > 0) {
      set({ pendingPinnedContextRemovalLabels: [] });
    }
    return pendingPinnedContextRemovalLabels;
  },

  anyStreaming: () => {
    const { tabOrder, tabMetaById } = get();
    return tabOrder.some((id) => tabMetaById[id]?.isStreaming);
  },

  sendPrompt: async (
    userPrompt: string,
    contextOverride?: PromptContextOverride,
    options?: { tabId?: string; preserveTabProvider?: boolean },
  ) => {
    let state = get();
    let activeTabId = options?.tabId ?? state.activeTabId;
    let activeTab = state.tabMetaById[activeTabId];
    if (!activeTab || activeTab.isStreaming) return;
    if (activeTab.historyLoading) {
      log.warn("sendPrompt skipped: session history is still loading", {
        tab: activeTabId,
      });
      return;
    }

    const docState = useDocumentStore.getState();
    const projectPath = docState.projectRoot;
    if (!projectPath) {
      set((s) =>
        applyTabMetaUpdate(s, activeTabId, { error: "No project open" }),
      );
      return;
    }

    if (activeTab.projectPath && activeTab.projectPath !== projectPath) {
      get().resetForProject(projectPath);
      state = get();
      activeTabId = state.activeTabId;
      activeTab = state.tabMetaById[activeTabId];
      if (!activeTab || activeTab.isStreaming) return;
    }

    // Base64 of any pasted images, for the native runtime's vision support.
    const nativeImages = (activeTab.draft.pinnedContexts ?? [])
      .map((c) => c.imageDataUrl)
      .filter((u): u is string => !!u)
      .map((u) => u.replace(/^data:image\/[^;]+;base64,/, ""));

    const { selectedModel, effortLevel, selectedProviderModels } = state;
    const sessionId = activeTab.sessionId;
    const tabSelectedProviderCredentialId =
      selectedCredentialForProviderKey(activeTab.providerKey) ??
      state.selectedProviderCredentialId;
    let providerCredentialId =
      tabSelectedProviderCredentialId &&
      tabSelectedProviderCredentialId !== CLAUDE_CODE_PROVIDER_ID
        ? tabSelectedProviderCredentialId
        : null;

    if (options?.preserveTabProvider && activeTab.providerKey) {
      const tabProviderCredentialId = providerCredentialIdFromSessionKey(
        activeTab.providerKey,
      );
      if (tabProviderCredentialId === CLAUDE_CODE_PROVIDER_ID) {
        providerCredentialId = null;
      } else if (tabProviderCredentialId !== undefined) {
        providerCredentialId = tabProviderCredentialId;
      }
    }

    const providerModelOverride = providerCredentialId
      ? selectedProviderModels[providerCredentialId] || null
      : null;
    const requestProviderKey = providerSessionKey(providerCredentialId);
    const previousProviderKey = activeTab?.sessionProviderKey ?? null;
    const providerChanged =
      !!sessionId &&
      !!previousProviderKey &&
      previousProviderKey !== requestProviderKey;
    const switchingDirectProviderToClaudeCode =
      providerChanged &&
      requestProviderKey === CLAUDE_CODE_PROVIDER_ID &&
      previousProviderKey !== CLAUDE_CODE_PROVIDER_ID;
    const agentBackend = useSettingsStore.getState().agentBackend;
    const nativeMode = backendUsesNativeRuntime(agentBackend);
    // Cursor and the Claude CLI cannot resume a Manvi session. Dropping the
    // id here also keeps it off the tab, so the next send does not retry it.
    const manviEngine =
      nativeMode || (agentBackend === "claude-code" && !providerCredentialId);
    const sessionIsManvi = !!sessionId?.startsWith("manvi:");
    const handoffFromManvi = sessionIsManvi && !manviEngine;
    const resumeSessionId =
      switchingDirectProviderToClaudeCode || handoffFromManvi
        ? null
        : (sessionId ?? null);
    if (switchingDirectProviderToClaudeCode) {
      // This send starts a fresh Manvi process and inlines prior turns.
      // Keep the stored id for a later return to Manvi, but do not let this
      // tab load it again before the new process reports its own session.
      suppressManviResume.add(activeTabId);
    }

    const sendStart = performance.now();
    const streamingStartedAt = Date.now();
    openChatDrawer();
    log.info("sendPrompt start", {
      sessionId: !!sessionId,
      providerChanged,
      hasContext: !!contextOverride,
      tab: activeTabId,
    });

    recordPersonalizationEvent("chat_sent", { text: userPrompt.trim() });

    // Compute context label for display in chat history — a chip showing which
    // editor context was attached to this message.
    const activeFile = docState.files.find(
      (f) => f.id === docState.activeFileId,
    );
    let contextLabel: string | null = null;

    if (contextOverride) {
      contextLabel = contextOverride.label;
    } else if (activeFile) {
      const selRange = docState.selectionRange;
      if (selRange && activeFile.content && selRange.end > selRange.start) {
        const content = activeFile.content;
        const startLine = offsetToLineCol(content, selRange.start).line;
        const endLine = offsetToLineCol(content, selRange.end).line;
        contextLabel =
          startLine === endLine
            ? `@${activeFile.relativePath}:${startLine}`
            : `@${activeFile.relativePath}:${startLine}-${endLine}`;
      } else if (manviEngine) {
        // Manvi turns attach the open file as its own field, including Claude
        // chat. The chip is the only place that attachment is visible.
        contextLabel = `@${activeFile.relativePath}`;
      }
    }

    // Add user message to the list for display (with context label visible)
    const displayText = contextLabel
      ? `${contextLabel}\n${userPrompt}`
      : userPrompt;
    const userMessage: ClaudeStreamMessage = {
      type: "user",
      message: {
        content: [{ type: "text", text: displayText }],
      },
    };

    // Auto-set tab title from first prompt
    const currentCommitted =
      state.committedMessagesByTabId[activeTabId] ?? EMPTY_MESSAGES;
    const isFirstMessage = activeTab && currentCommitted.length === 0;
    const tabTitle = isFirstMessage
      ? summarizeChatTitle(userPrompt)
      : undefined;

    set((s) => {
      const currentTab = s.tabMetaById[activeTabId];
      const existingCommitted =
        s.committedMessagesByTabId[activeTabId] ?? EMPTY_MESSAGES;
      const nextCommitted = [...existingCommitted, userMessage];
      updatePendingToolsForMessage(activeTabId, userMessage, nextCommitted);
      const temporaryFilePaths = Array.from(
        new Set([
          ...(currentTab?.pendingTemporaryFilePaths ?? []),
          ...(contextOverride?.temporaryFilePaths ?? []),
        ]),
      );
      const tabUpdates: Partial<TabMeta> = {
        projectPath,
        sessionId: resumeSessionId,
        providerKey: requestProviderKey,
        sessionProviderKey: requestProviderKey,
        isStreaming: true,
        streamingStartedAt,
        streamingPhase: null,
        error: null,
        pendingTemporaryFilePaths: temporaryFilePaths,
      };
      if (tabTitle) tabUpdates.title = tabTitle;
      return {
        ...applyTabMetaUpdate(s, activeTabId, tabUpdates),
        ...applyCommittedMessagesUpdate(s, activeTabId, nextCommitted),
        activeStreamByTabId: {
          ...s.activeStreamByTabId,
          [activeTabId]: null,
        },
        activeProjectPath: projectPath,
        _cancelledTabs: cancelledWithout(s._cancelledTabs, activeTabId),
      };
    });

    // Arm the bootstrap watchdog once the tab is streaming; it switches to the
    // idle timer on the first backend event (including heartbeats during tools).
    get()._beginStreamWatchdog(activeTabId);
    set((s) => applyTabMetaUpdate(s, activeTabId, { streamingPhase: "prep" }));
    const prepHeartbeat = setInterval(() => {
      const tab = get().tabMetaById[activeTabId];
      if (!tab?.isStreaming || tab.streamingPhase !== "prep") return;
      // streamingPhase is already "prep" — no store write needed.
    }, PREP_HEARTBEAT_MS);

    try {
      // Flush unsaved edits to disk so Claude reads the latest content
      if (docState.files.some((f) => f.isDirty)) {
        log.debug("saving dirty files...");
        await docState.saveAllFiles();
        log.debug("saveAllFiles done");
      }

      // Trigger automatic personalization extraction in the background
      const activeDoc = docState.files.find(
        (f) => f.id === docState.activeFileId,
      );
      if (activeDoc?.content) {
        usePersonalizationStore
          .getState()
          .analyzeLaTeXContent(activeDoc.relativePath, activeDoc.content);
      }
      // Re-read the tab so messages appended during the awaits above
      // (e.g. a concurrently finishing stream) are included.
      const latestMessages =
        get().committedMessagesByTabId[activeTabId] ?? EMPTY_MESSAGES;
      void usePersonalizationStore
        .getState()
        .analyzeChatConversation(latestMessages);

      // Snapshot before agent edit
      if (projectPath) {
        try {
          log.debug("creating snapshot...");
          const snapshotLabel = getChatLabels(
            useSettingsStore.getState().agentBackend,
          ).snapshotBeforeEdit;
          await useHistoryStore
            .getState()
            .createSnapshot(projectPath, snapshotLabel);
          log.debug("snapshot done");
        } catch {
          /* snapshot failure should not block the agent */
        }
      }

      // Build prompt with full context for Claude
      let prompt = userPrompt;
      if (activeFile) {
        const selRange = docState.selectionRange;
        const selectedText =
          selRange && activeFile.content
            ? activeFile.content.slice(selRange.start, selRange.end)
            : null;
        let ctx = `[Currently open file: ${activeFile.relativePath}]`;
        if (contextOverride) {
          ctx += `\n[Selection: ${contextOverride.label}]`;
          ctx += `\n[Selected text:\n${contextOverride.selectedText}\n]`;
        } else if (selectedText && selRange) {
          const content = activeFile.content ?? "";
          const startLC = offsetToLineCol(content, selRange.start);
          const endLC = offsetToLineCol(content, selRange.end);
          ctx += `\n[Selection: @${activeFile.relativePath}:${startLC.line}:${startLC.col}-${endLC.line}:${endLC.col}]`;
          ctx += `\n[Selected text:\n${selectedText}\n]`;
        }
        prompt = `${ctx}\n\n${userPrompt}`;
      }

      if (switchingDirectProviderToClaudeCode || handoffFromManvi) {
        const priorContext = buildProviderSwitchContext(
          priorTurnMessages(get(), activeTabId, userMessage),
        );
        if (priorContext) {
          prompt = `${priorContext}\n\n${prompt}`;
        }
      }

      const chatContextChunks = [
        buildCompileStateContext(),
        buildBibliographyContext(),
      ].filter((c): c is string => Boolean(c?.trim()));
      const compileStatePrompt = chatContextChunks.join("\n\n") || null;
      const semanticConfig = resolveSemanticConfig();
      const compressorHandledContext =
        semanticConfig.enabled &&
        semanticConfig.compressorEnabled &&
        chatContextChunks.length > 0;

      if (!compressorHandledContext && compileStatePrompt) {
        prompt = `${compileStatePrompt}\n\n${prompt}`;
      }

      log.info("invoking CLI", {
        promptLength: prompt.length,
        mode: resumeSessionId ? "resume" : "new",
      });

      syncSemanticLayerConfig();

      const ns = useSettingsStore.getState();

      if (
        isNativeOllamaBackend(agentBackend) ||
        isNativeOpenAiCompatBackend(agentBackend)
      ) {
        const creds = useClaudeSetupStore.getState().openAiCredentials ?? [];
        const isOllama = (c?: { base_url?: string | null }) =>
          isOllamaBaseUrl(c?.base_url);
        const isGroq = (c?: { base_url?: string | null }) =>
          isGroqBaseUrl(c?.base_url);
        const selected = creds.find((c) => c.id === providerCredentialId);
        const ollamaCred =
          (selected && isOllama(selected) ? selected : undefined) ??
          creds.find(isOllama);
        const groqCred =
          (selected && isGroq(selected) ? selected : undefined) ??
          creds.find(isGroq);
        // native-api: any non-Ollama OpenAI-compat credential (Gemini, OpenRouter, Groq, …)
        const apiCred =
          (selected && !isOllama(selected) ? selected : undefined) ??
          creds.find((c) => !isOllama(c)) ??
          null;
        const openaiCred = isNativeGroqBackend(agentBackend)
          ? groqCred
          : isNativeApiBackend(agentBackend)
            ? apiCred
            : null;
        const nativeModel = isNativeOpenAiCompatBackend(agentBackend)
          ? ns.nativeGroqModel?.trim() ||
            (openaiCred
              ? selectedProviderModels[openaiCred.id]?.trim() ||
                openaiCred.model?.trim()
              : null) ||
            (isNativeGroqBackend(agentBackend) ? GROQ_DEFAULT_MODEL : null)
          : ns.nativeOllamaModel?.trim() ||
            (ollamaCred
              ? selectedProviderModels[ollamaCred.id]?.trim() ||
                ollamaCred.model?.trim()
              : null) ||
            null;
        let nativePrompt = userPrompt;
        if (!nativeSeededTabs.has(activeTabId)) {
          const priorContext = buildProviderSwitchContext(
            priorTurnMessages(get(), activeTabId, userMessage),
          );
          if (priorContext) nativePrompt = `${priorContext}\n\n${userPrompt}`;
        }
        const docStateNative = useDocumentStore.getState();
        const activeDoc = docStateNative.files.find(
          (f) => f.id === docStateNative.activeFileId,
        );
        const activeFilePath = activeDoc?.relativePath ?? null;
        const sel = docStateNative.selectionRange;
        const liveSelText =
          activeDoc?.content && sel && sel.end > sel.start
            ? activeDoc.content.slice(sel.start, sel.end)
            : null;
        const rawSelection = contextOverride?.selectedText ?? liveSelText;
        const selection = rawSelection ? rawSelection.slice(0, 4000) : null;
        let selectionStartLine: number | null = null;
        let selectionEndLine: number | null = null;
        const selContent = activeDoc?.content;
        if (selContent && contextOverride?.selectedText) {
          const at = selContent.indexOf(contextOverride.selectedText);
          if (
            at >= 0 &&
            selContent.indexOf(contextOverride.selectedText, at + 1) === -1
          ) {
            selectionStartLine = offsetToLineCol(selContent, at).line;
            selectionEndLine = offsetToLineCol(
              selContent,
              at + contextOverride.selectedText.length,
            ).line;
          }
        } else if (selContent && sel && sel.end > sel.start) {
          selectionStartLine = offsetToLineCol(selContent, sel.start).line;
          selectionEndLine = offsetToLineCol(selContent, sel.end).line;
        }

        const prepared = await prepareChatSemanticInference(
          {
            prompt: nativePrompt,
            defaultModel: nativeModel,
            contextChunks: chatContextChunks,
          },
          aiEmbed,
        );

        if (prepared.cachedResponse != null) {
          await invoke("deliver_cached_native_reply", {
            tabId: activeTabId,
            response: prepared.cachedResponse,
          });
          nativeSeededTabs.add(activeTabId);
          log.info(
            `sendPrompt complete (semantic cache) in ${(performance.now() - sendStart).toFixed(0)}ms`,
          );
          return;
        }

        trackSemanticTurn(activeTabId, {
          prompt: prepared.prompt,
          system: prepared.system,
        });

        const useOpenAiCompat = isNativeOpenAiCompatBackend(agentBackend);
        await invoke("run_native_agent", {
          projectPath,
          prompt: prepared.prompt,
          tabId: activeTabId,
          model: prepared.model || nativeModel || null,
          baseUrl: useOpenAiCompat
            ? openaiCred?.base_url ||
              (isNativeGroqBackend(agentBackend) ? GROQ_PROVIDER_BASE : null)
            : ollamaCred?.base_url || null,
          images: nativeImages.length ? nativeImages : null,
          numCtx: ns.nativeNumCtx ?? null,
          temperature: ns.nativeTemperature ?? null,
          keepAlive: ns.nativeKeepAlive || null,
          effortLevel,
          activeFile: activeFilePath,
          selection,
          selectionStartLine,
          selectionEndLine,
          personalizationPrompt: null,
          compileStatePrompt: compressorHandledContext
            ? null
            : compileStatePrompt,
          chatOnly: useOpenAiCompat ? false : resolveNativeChatOnlyFlag(),
          chatProvider: useOpenAiCompat ? "openai-compat" : "ollama",
          apiKey: null,
          providerCredentialId: useOpenAiCompat
            ? (openaiCred?.id ?? providerCredentialId)
            : (ollamaCred?.id ?? providerCredentialId),
          sessionId: manviSessionForTurn(
            projectPath,
            resumeSessionId,
            activeTabId,
            !switchingDirectProviderToClaudeCode,
          ),
        });
        nativeSeededTabs.add(activeTabId);
      } else if (agentBackend === "cursor-cli") {
        const prepared = await prepareChatSemanticInference(
          {
            prompt,
            defaultModel: selectedModel,
            contextChunks: chatContextChunks,
            skipRouter: true,
          },
          aiEmbed,
        );

        if (prepared.cachedResponse != null) {
          await invoke("deliver_cached_native_reply", {
            tabId: activeTabId,
            response: prepared.cachedResponse,
          });
          log.info(
            `sendPrompt complete (semantic cache) in ${(performance.now() - sendStart).toFixed(0)}ms`,
          );
          return;
        }

        trackSemanticTurn(activeTabId, {
          prompt: prepared.prompt,
          system: prepared.system,
        });
        prompt = prepared.prompt;

        const cursorArgs = {
          projectPath,
          prompt,
          tabId: activeTabId,
          useAcp: ns.cursorAcpPreferred,
        };
        if (resumeSessionId) {
          await invoke("resume_cursor_agent", {
            ...cursorArgs,
            sessionId: resumeSessionId,
          });
        } else {
          await invoke("execute_cursor_agent", cursorArgs);
        }
      } else if (providerCredentialId) {
        const prepared = await prepareChatSemanticInference(
          {
            prompt,
            defaultModel: selectedModel,
            contextChunks: chatContextChunks,
            skipRouter: true,
          },
          aiEmbed,
        );

        if (prepared.cachedResponse != null) {
          await invoke("deliver_cached_native_reply", {
            tabId: activeTabId,
            response: prepared.cachedResponse,
          });
          log.info(
            `sendPrompt complete (semantic cache) in ${(performance.now() - sendStart).toFixed(0)}ms`,
          );
          return;
        }

        trackSemanticTurn(activeTabId, {
          prompt: prepared.prompt,
          system: prepared.system,
        });
        prompt = prepared.prompt;

        if (resumeSessionId) {
          await invoke("resume_claude_code", {
            projectPath,
            sessionId: resumeSessionId,
            prompt,
            tabId: activeTabId,
            model: selectedModel,
            effortLevel,
            providerCredentialId,
            providerModelOverride,
          });
        } else {
          await invoke("execute_claude_code", {
            projectPath,
            prompt,
            tabId: activeTabId,
            model: selectedModel,
            effortLevel,
            providerCredentialId,
            providerModelOverride,
          });
        }
      } else {
        // Claude chat is a Manvi turn. File, selection, and compile state
        // travel as their own fields so the host prefix is not applied twice.
        let manviPrompt = userPrompt;
        // A provider switch starts a new Manvi process, so prior turns have to
        // ride in the prompt even when this tab already seeded a Manvi session.
        if (
          switchingDirectProviderToClaudeCode ||
          !nativeSeededTabs.has(activeTabId)
        ) {
          const priorContext = buildProviderSwitchContext(
            priorTurnMessages(get(), activeTabId, userMessage),
          );
          if (priorContext) manviPrompt = `${priorContext}\n\n${userPrompt}`;
        }
        const docStateManvi = useDocumentStore.getState();
        const activeDocManvi = docStateManvi.files.find(
          (f) => f.id === docStateManvi.activeFileId,
        );
        const activeFilePath = activeDocManvi?.relativePath ?? null;
        const sel = docStateManvi.selectionRange;
        const liveSelText =
          activeDocManvi?.content && sel && sel.end > sel.start
            ? activeDocManvi.content.slice(sel.start, sel.end)
            : null;
        const rawSelection = contextOverride?.selectedText ?? liveSelText;
        const selection = rawSelection ? rawSelection.slice(0, 4000) : null;
        let selectionStartLine: number | null = null;
        let selectionEndLine: number | null = null;
        const selContent = activeDocManvi?.content;
        if (selContent && contextOverride?.selectedText) {
          const at = selContent.indexOf(contextOverride.selectedText);
          if (
            at >= 0 &&
            selContent.indexOf(contextOverride.selectedText, at + 1) === -1
          ) {
            selectionStartLine = offsetToLineCol(selContent, at).line;
            selectionEndLine = offsetToLineCol(
              selContent,
              at + contextOverride.selectedText.length,
            ).line;
          }
        } else if (selContent && sel && sel.end > sel.start) {
          selectionStartLine = offsetToLineCol(selContent, sel.start).line;
          selectionEndLine = offsetToLineCol(selContent, sel.end).line;
        }
        const catalogueModel = claudeCatalogueId(selectedModel);
        const manviPrepared = await prepareChatSemanticInference(
          {
            prompt: manviPrompt,
            defaultModel: catalogueModel,
            contextChunks: chatContextChunks,
            skipRouter: true,
          },
          aiEmbed,
        );
        if (manviPrepared.cachedResponse != null) {
          await invoke("deliver_cached_native_reply", {
            tabId: activeTabId,
            response: manviPrepared.cachedResponse,
          });
          nativeSeededTabs.add(activeTabId);
          log.info(
            `sendPrompt complete (semantic cache) in ${(performance.now() - sendStart).toFixed(0)}ms`,
          );
          return;
        }
        trackSemanticTurn(activeTabId, {
          prompt: manviPrepared.prompt,
          system: manviPrepared.system,
        });
        await invoke("run_native_agent", {
          projectPath,
          prompt: manviPrepared.prompt,
          tabId: activeTabId,
          model: catalogueModel,
          baseUrl: null,
          images: nativeImages.length ? nativeImages : null,
          numCtx: null,
          temperature: null,
          keepAlive: null,
          effortLevel,
          activeFile: activeFilePath,
          selection,
          selectionStartLine,
          selectionEndLine,
          personalizationPrompt: null,
          compileStatePrompt: compressorHandledContext
            ? null
            : compileStatePrompt,
          chatOnly: false,
          chatProvider: "anthropic",
          apiKey: null,
          providerCredentialId: null,
          sessionId: manviSessionForTurn(
            projectPath,
            resumeSessionId,
            activeTabId,
            !switchingDirectProviderToClaudeCode,
          ),
        });
        nativeSeededTabs.add(activeTabId);
      }
      log.info(
        `sendPrompt complete in ${(performance.now() - sendStart).toFixed(0)}ms`,
      );
    } catch (err: any) {
      clearSemanticTurn(activeTabId);
      log.error(
        `sendPrompt failed after ${(performance.now() - sendStart).toFixed(0)}ms`,
        { error: String(err) },
      );
      get()._stopStreaming(activeTabId, {
        error: err?.message || String(err),
        reconcileTools: true,
      });
    } finally {
      clearInterval(prepHeartbeat);
    }
  },

  queueGuidance: (tabId, prompt, contextOverride) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    set((state) => {
      const tab = state.tabMetaById[tabId];
      if (!tab) return {};
      const queuedGuidance = [
        ...(tab.queuedGuidance ?? []),
        {
          id: nextGuidanceId(),
          prompt: trimmed,
          contextOverride,
          createdAt: Date.now(),
        },
      ];
      return applyTabMetaUpdate(state, tabId, { queuedGuidance });
    });
  },

  consumeQueuedGuidance: (tabId, guidanceId) => {
    const state = get();
    const tab = state.tabMetaById[tabId];
    const queue = tab?.queuedGuidance ?? [];
    const displayedIndex = queue.findIndex(
      (guidance) => guidance.displayedInChat,
    );
    const targetIndex = guidanceId
      ? queue.findIndex((guidance) => guidance.id === guidanceId)
      : displayedIndex >= 0
        ? displayedIndex
        : 0;
    const next = targetIndex >= 0 ? queue[targetIndex] : null;
    if (!next) {
      if (tab?.forceQueuedGuidanceOnComplete) {
        set((s) =>
          applyTabMetaUpdate(s, tabId, {
            forceQueuedGuidanceOnComplete: false,
            forcedQueuedGuidanceId: null,
          }),
        );
      }
      return null;
    }
    const rest = queue.filter((_, index) => index !== targetIndex);
    set((s) =>
      applyTabMetaUpdate(s, tabId, {
        queuedGuidance: rest,
        forceQueuedGuidanceOnComplete: false,
        forcedQueuedGuidanceId: null,
      }),
    );
    return next;
  },

  displayQueuedGuidanceInChat: (tabId, guidanceId) => {
    let displayedId: string | null = null;
    set((state) => {
      const tab = state.tabMetaById[tabId];
      const queue = tab?.queuedGuidance ?? [];
      const targetId = guidanceId ?? queue[0]?.id;
      if (!tab || !targetId || queue.length === 0) return {};
      displayedId = targetId;
      return applyTabMetaUpdate(state, tabId, {
        queuedGuidance: queue.map((guidance) => ({
          ...guidance,
          displayedInChat: guidance.displayedInChat || guidance.id === targetId,
        })),
      });
    });
    return displayedId;
  },

  removeQueuedGuidance: (tabId, guidanceId) => {
    set((state) => {
      const tab = state.tabMetaById[tabId];
      if (!tab) return {};
      const queuedGuidance = (tab.queuedGuidance ?? []).filter(
        (guidance) => guidance.id !== guidanceId,
      );
      const nextForcedGuidanceId =
        tab.forcedQueuedGuidanceId === guidanceId
          ? (queuedGuidance.find((guidance) => guidance.displayedInChat)?.id ??
            null)
          : tab.forcedQueuedGuidanceId;
      return applyTabMetaUpdate(state, tabId, {
        queuedGuidance,
        ...(tab.forcedQueuedGuidanceId === guidanceId
          ? {
              forceQueuedGuidanceOnComplete: nextForcedGuidanceId !== null,
              forcedQueuedGuidanceId: nextForcedGuidanceId,
            }
          : {}),
      });
    });
  },

  clearQueuedGuidance: (tabId) => {
    set((state) =>
      applyTabMetaUpdate(state, tabId, {
        queuedGuidance: [],
        forceQueuedGuidanceOnComplete: false,
        forcedQueuedGuidanceId: null,
      }),
    );
  },

  consumeTemporaryFilePaths: (tabId) => {
    const paths = get().tabMetaById[tabId]?.pendingTemporaryFilePaths ?? [];
    if (paths.length > 0) {
      set((state) =>
        applyTabMetaUpdate(state, tabId, { pendingTemporaryFilePaths: [] }),
      );
    }
    return paths;
  },

  forceQueuedGuidanceNow: async (tabId, guidanceId) => {
    const tab = get().tabMetaById[tabId];
    if (!tab?.isStreaming || !(tab.queuedGuidance?.length ?? 0)) return;
    const targetId = get().displayQueuedGuidanceInChat(tabId, guidanceId);
    if (!targetId) return;

    set((state) => {
      const currentTab = state.tabMetaById[tabId];
      const existingForcedId = currentTab?.forcedQueuedGuidanceId ?? null;
      const existingForcedStillQueued = (currentTab?.queuedGuidance ?? []).some(
        (guidance) => guidance.id === existingForcedId,
      );
      return applyTabMetaUpdate(state, tabId, {
        forceQueuedGuidanceOnComplete: true,
        forcedQueuedGuidanceId: existingForcedStillQueued
          ? existingForcedId
          : targetId,
      });
    });

    try {
      const backend = useSettingsStore.getState().agentBackend;
      if (backend === "cursor-cli") {
        await invoke("cancel_cursor_agent", { tabId });
        set((s) => ({
          _cancelledTabs: cancelledWith(s._cancelledTabs, tabId),
        }));
      } else if (tabUsesClaudeCli(tabId, backend)) {
        const interrupted = await invoke<boolean>(
          "interrupt_claude_execution",
          {
            tabId,
          },
        );
        if (interrupted) {
          set((s) => ({
            _cancelledTabs: cancelledWith(s._cancelledTabs, tabId),
          }));
        }
      } else {
        await invoke("stop_native_agent", { tabId });
        set((s) => ({
          _cancelledTabs: cancelledWith(s._cancelledTabs, tabId),
        }));
      }
    } catch (err: any) {
      set((state) => {
        const currentTab = state.tabMetaById[tabId];
        const existingForcedId = currentTab?.forcedQueuedGuidanceId ?? null;
        const nextForcedId =
          existingForcedId && existingForcedId !== targetId
            ? existingForcedId
            : null;
        return applyTabMetaUpdate(state, tabId, {
          queuedGuidance: (currentTab?.queuedGuidance ?? []).map((guidance) =>
            guidance.id === targetId
              ? { ...guidance, displayedInChat: false }
              : guidance,
          ),
          forceQueuedGuidanceOnComplete: nextForcedId !== null,
          forcedQueuedGuidanceId: nextForcedId,
          error: err?.message || String(err),
        });
      });
    }
  },

  cancelExecution: async (tabId) => {
    const activeTabId = tabId ?? get().activeTabId;
    const tab = get().tabMetaById[activeTabId];
    if (!tab?.isStreaming) return;
    set((s) => ({
      _cancelledTabs: cancelledWith(s._cancelledTabs, activeTabId),
    }));
    // Surface a "Stopped." marker while the tab is still streaming, so it isn't
    // dropped by the handleStreamMessage isStreaming guard. subtype "cancelled"
    // is treated as non-error (use-claude-events) and renders as a plain result,
    // so the user gets acknowledgment their Stop took effect instead of dead-air.
    get()._appendMessage(activeTabId, {
      type: "result",
      subtype: "cancelled",
      is_error: false,
      result: "Stopped.",
    } as ClaudeStreamMessage);
    get()._stopStreaming(activeTabId, {
      stopBackend: true,
      reconcileTools: true,
    });
    set((s) =>
      applyTabMetaUpdate(s, activeTabId, {
        queuedGuidance: [],
        forceQueuedGuidanceOnComplete: false,
        forcedQueuedGuidanceId: null,
      }),
    );
  },

  resendFromMessage: async (messageIndex, newText) => {
    const state = get();
    const tabId = state.activeTabId;
    const tab = state.tabMetaById[tabId];
    if (!tab || tab.isStreaming) return;
    const committed = state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
    const target = committed[messageIndex];
    if (!target || target.type !== "user") return;

    const text = (newText ?? recoverPromptFromUserMessage(target)).trim();
    if (!text) return;

    // Drop the target user message and everything after it, then resend.
    const truncated = committed.slice(0, messageIndex);
    resetPendingToolsForTab(tabId, truncated);
    set((s) => ({
      ...applyTabMetaUpdate(s, tabId, { error: null }),
      ...applyCommittedMessagesUpdate(s, tabId, truncated),
      activeStreamByTabId: {
        ...s.activeStreamByTabId,
        [tabId]: null,
      },
    }));
    await get().sendPrompt(text, undefined, {
      tabId,
      preserveTabProvider: true,
    });
  },

  retryLastPrompt: async (tabId) => {
    const state = get();
    const id = tabId ?? state.activeTabId;
    const tab = state.tabMetaById[id];
    if (!tab || tab.isStreaming) return;

    const committed = state.committedMessagesByTabId[id] ?? EMPTY_MESSAGES;
    const lastUserIdx = findLastUserMessageIndex(committed);
    if (lastUserIdx < 0) return;

    set((s) => applyTabMetaUpdate(s, id, { error: null }));

    const wasActive = state.activeTabId === id;
    if (!wasActive) {
      get().setActiveTab(id);
    }
    await get().resendFromMessage(lastUserIdx);
  },

  clearMessages: () => {
    const { activeTabId } = get();
    const activeTab = get().tabMetaById[activeTabId];
    if (activeTab?.isStreaming) {
      get()._stopStreaming(activeTabId, {
        stopBackend: true,
        reconcileTools: true,
      });
    }
    // Also clear the native runtime's per-tab conversation memory.
    nativeSeededTabs.delete(activeTabId);
    // Allow a fresh AI title for the next conversation in this reused tab.
    aiTitleRefinedTabs.delete(activeTabId);
    const cleared: ClaudeStreamMessage[] = [];
    resetPendingToolsForTab(activeTabId, cleared);
    void Promise.resolve(
      invoke("clear_native_session", { tabId: activeTabId }),
    ).catch(() => {});
    set((s) => ({
      ...applyTabMetaUpdate(s, activeTabId, {
        error: null,
        isStreaming: false,
        streamingStartedAt: null,
        streamingPhase: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        queuedGuidance: [],
        forceQueuedGuidanceOnComplete: false,
        forcedQueuedGuidanceId: null,
        draft: { input: "", pinnedContexts: [] },
      }),
      ...applyCommittedMessagesUpdate(s, activeTabId, cleared),
      activeStreamByTabId: {
        ...s.activeStreamByTabId,
        [activeTabId]: null,
      },
    }));
  },

  resetForProject: (projectPath) => {
    const state = get();
    const tabsAlreadyScoped =
      state.activeProjectPath === projectPath &&
      state.tabOrder.every(
        (id) => state.tabMetaById[id]?.projectPath === projectPath,
      );
    if (tabsAlreadyScoped) return;

    for (const id of state.tabOrder) {
      const tab = state.tabMetaById[id];
      if (tab?.isStreaming) {
        get()._stopStreaming(id, {
          stopBackend: true,
          reconcileTools: true,
        });
      } else {
        get()._clearStreamWatchdog(id);
      }
      resetPendingToolsForTab(id);
    }

    const id = nextTabId();
    const tab = makeDefaultTabMeta(id, projectPath);
    const nextMessages: ClaudeStreamMessage[] = [];
    resetPendingToolsForTab(id, nextMessages);
    const nextSelectedProviderCredentialId =
      selectedCredentialForProviderKey(tab.providerKey) ??
      CLAUDE_CODE_PROVIDER_ID;
    persistSelectedProviderCredentialId(nextSelectedProviderCredentialId);

    set({
      tabOrder: [id],
      tabMetaById: { [id]: tab },
      committedMessagesByTabId: { [id]: nextMessages },
      activeStreamByTabId: { [id]: null },
      activeTabId: id,
      activeProjectPath: projectPath,
      messages: nextMessages,
      sessionId: tab.sessionId,
      isStreaming: tab.isStreaming,
      streamingStartedAt: tab.streamingStartedAt,
      streamingPhase: tab.streamingPhase,
      error: tab.error,
      totalInputTokens: tab.totalInputTokens,
      totalOutputTokens: tab.totalOutputTokens,
      pendingAttachments: [],
      pendingComposerInput: null,
      pendingPinnedContextRemovalLabels: [],
      selectedProviderCredentialId: nextSelectedProviderCredentialId,
      _cancelledTabs: new Set(),
    });
  },

  newSession: () => {
    log.info("Starting new session");
    const { activeTabId, tabMetaById } = get();
    const activeTab = tabMetaById[activeTabId];
    const projectPath =
      get().activeProjectPath ??
      useDocumentStore.getState().projectRoot ??
      null;
    if (activeTab?.isStreaming) {
      const id = nextTabId();
      suppressManviResume.add(id);
      const newTab: TabMeta = {
        ...makeDefaultTabMeta(id, projectPath),
        providerKey:
          activeTab.providerKey ??
          providerKeyForSelectedCredential(get().selectedProviderCredentialId),
      };
      const nextMessages: ClaudeStreamMessage[] = [];
      resetPendingToolsForTab(id, nextMessages);
      set((s) => ({
        tabOrder: [...s.tabOrder, id],
        tabMetaById: { ...s.tabMetaById, [id]: newTab },
        committedMessagesByTabId: {
          ...s.committedMessagesByTabId,
          [id]: nextMessages,
        },
        activeStreamByTabId: { ...s.activeStreamByTabId, [id]: null },
        activeTabId: id,
        activeProjectPath: projectPath,
        messages: nextMessages,
        sessionId: newTab.sessionId,
        isStreaming: newTab.isStreaming,
        streamingStartedAt: newTab.streamingStartedAt,
        streamingPhase: newTab.streamingPhase,
        error: newTab.error,
        totalInputTokens: newTab.totalInputTokens,
        totalOutputTokens: newTab.totalOutputTokens,
        selectedProviderCredentialId: selectedCredentialForProviderKey(
          newTab.providerKey,
        ),
      }));
      return;
    }

    // "New Chat" reuses the same tab id, so also wipe the native runtime's
    // per-tab memory — otherwise the local model carries prior context into the
    // new conversation (mirrors clearMessages / closeTab).
    nativeSeededTabs.delete(activeTabId);
    aiTitleRefinedTabs.delete(activeTabId);
    suppressManviResume.add(activeTabId);
    clearManviResume(projectPath);
    get()._clearStreamWatchdog(activeTabId);
    const cleared: ClaudeStreamMessage[] = [];
    resetPendingToolsForTab(activeTabId, cleared);
    void Promise.resolve(
      invoke("clear_native_session", { tabId: activeTabId }),
    ).catch(() => {});

    set((s) => ({
      ...applyTabMetaUpdate(s, activeTabId, {
        sessionId: null,
        projectPath,
        providerKey:
          activeTab?.providerKey ??
          providerKeyForSelectedCredential(s.selectedProviderCredentialId),
        sessionProviderKey: null,
        error: null,
        isStreaming: false,
        streamingStartedAt: null,
        streamingPhase: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        title: "New Chat",
        queuedGuidance: [],
        forceQueuedGuidanceOnComplete: false,
        forcedQueuedGuidanceId: null,
      }),
      ...applyCommittedMessagesUpdate(s, activeTabId, cleared),
      activeStreamByTabId: {
        ...s.activeStreamByTabId,
        [activeTabId]: null,
      },
      activeProjectPath: projectPath,
    }));
  },

  resumeSession: async (sessionId: string, title?: string) => {
    log.info(`Resuming session: ${sessionId.slice(0, 8)}`);
    const sessionTitle = title?.trim() || undefined;
    const projectPath = useDocumentStore.getState().projectRoot;
    const state = get();
    let { activeTabId } = state;
    const existingTabId = state.tabOrder.find((id) => {
      const tab = state.tabMetaById[id];
      return tab?.sessionId === sessionId && tab.projectPath === projectPath;
    });
    const existingTab = existingTabId
      ? state.tabMetaById[existingTabId]
      : undefined;

    if (existingTab) {
      const nextTitle = sessionTitle ?? existingTab.title;
      activeTabId = existingTab.id;
      const nextSelectedProviderCredentialId =
        selectedCredentialForProviderKey(existingTab.providerKey) ??
        CLAUDE_CODE_PROVIDER_ID;
      persistSelectedProviderCredentialId(nextSelectedProviderCredentialId);
      const existingMessages =
        state.committedMessagesByTabId[existingTab.id] ?? EMPTY_MESSAGES;
      set((s) => ({
        tabMetaById: {
          ...s.tabMetaById,
          [existingTab.id]: { ...existingTab, title: nextTitle },
        },
        activeTabId: existingTab.id,
        activeProjectPath: projectPath ?? existingTab.projectPath,
        messages: existingMessages,
        sessionId: existingTab.sessionId,
        isStreaming: existingTab.isStreaming,
        streamingStartedAt: existingTab.streamingStartedAt,
        streamingPhase: existingTab.streamingPhase,
        error: existingTab.error,
        totalInputTokens: existingTab.totalInputTokens,
        totalOutputTokens: existingTab.totalOutputTokens,
        selectedProviderCredentialId: nextSelectedProviderCredentialId,
      }));
      if (existingTab.isStreaming) return;
    } else {
      const activeTab = state.tabMetaById[activeTabId];
      if (activeTab?.isStreaming) {
        const id = nextTabId();
        const newTab: TabMeta = {
          ...makeDefaultTabMeta(id, projectPath ?? state.activeProjectPath),
          providerKey:
            activeTab.providerKey ??
            providerKeyForSelectedCredential(
              get().selectedProviderCredentialId,
            ),
        };
        const nextMessages: ClaudeStreamMessage[] = [];
        resetPendingToolsForTab(id, nextMessages);
        activeTabId = id;
        set((s) => ({
          tabOrder: [...s.tabOrder, id],
          tabMetaById: { ...s.tabMetaById, [id]: newTab },
          committedMessagesByTabId: {
            ...s.committedMessagesByTabId,
            [id]: nextMessages,
          },
          activeStreamByTabId: { ...s.activeStreamByTabId, [id]: null },
          activeTabId,
          activeProjectPath: projectPath ?? newTab.projectPath,
          messages: nextMessages,
          sessionId: newTab.sessionId,
          isStreaming: newTab.isStreaming,
          streamingStartedAt: newTab.streamingStartedAt,
          streamingPhase: newTab.streamingPhase,
          error: newTab.error,
          totalInputTokens: newTab.totalInputTokens,
          totalOutputTokens: newTab.totalOutputTokens,
          selectedProviderCredentialId: selectedCredentialForProviderKey(
            newTab.providerKey,
          ),
        }));
      }
    }

    // Reset state with new session ID
    const emptyHistory: ClaudeStreamMessage[] = [];
    resetPendingToolsForTab(activeTabId, emptyHistory);
    set((s) => ({
      ...applyTabMetaUpdate(s, activeTabId, {
        projectPath: projectPath ?? null,
        sessionId,
        providerKey: null,
        sessionProviderKey: null,
        error: null,
        isStreaming: false,
        streamingStartedAt: null,
        streamingPhase: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        title: sessionTitle ?? "New Chat",
        queuedGuidance: [],
        forceQueuedGuidanceOnComplete: false,
        forcedQueuedGuidanceId: null,
        historyLoading: true,
      }),
      ...applyCommittedMessagesUpdate(s, activeTabId, emptyHistory),
      activeStreamByTabId: {
        ...s.activeStreamByTabId,
        [activeTabId]: null,
      },
      activeProjectPath: projectPath ?? null,
    }));

    try {
      // Load session history from JSONL file
      if (projectPath) {
        const history = await invoke<any[]>("load_session_history", {
          projectPath,
          sessionId,
        });

        // The Rust side already filtered to displayable entry types
        // (user/assistant/result + the system/init record used for provider
        // inference); keep this guard as defense in depth.
        const rawMessages: ClaudeStreamMessage[] = [];
        for (const entry of history) {
          const type = entry.type;
          if (type === "user" || type === "assistant" || type === "result") {
            rawMessages.push(entry as ClaudeStreamMessage);
          }
        }

        const messages = rawMessages.map(sanitizeStoredUserMessageForDisplay);
        resetPendingToolsForTab(activeTabId, messages);
        const totals = usageTotalsForMessages(messages);
        const providerKey = inferProviderKeyFromHistory(history);
        const selectedProviderCredentialId =
          providerCredentialIdFromSessionKey(providerKey);
        const nextSelectedProviderCredentialId =
          selectedProviderCredentialId === undefined
            ? CLAUDE_CODE_PROVIDER_ID
            : selectedProviderCredentialId;
        persistSelectedProviderCredentialId(nextSelectedProviderCredentialId);
        set((s) => ({
          ...applyTabMetaUpdate(s, activeTabId, {
            providerKey:
              providerKey ??
              providerKeyForSelectedCredential(
                nextSelectedProviderCredentialId,
              ),
            sessionProviderKey:
              providerKey ??
              providerKeyForSelectedCredential(
                nextSelectedProviderCredentialId,
              ),
            title: sessionTitle ?? titleForMessages(rawMessages) ?? "New Chat",
            totalInputTokens: totals.inputTokens,
            totalOutputTokens: totals.outputTokens,
          }),
          ...applyCommittedMessagesUpdate(s, activeTabId, messages),
          selectedProviderCredentialId: nextSelectedProviderCredentialId,
        }));
      }
    } catch (err) {
      log.error("Failed to load session history", { error: String(err) });
    } finally {
      set((s) => ({
        ...applyTabMetaUpdate(s, activeTabId, { historyLoading: false }),
      }));
    }

    // The resumed conversation lives only in the UI; the native runtime has no
    // memory of it. Drop the seeded flag and any stale native memory so the next
    // native turn re-seeds from the loaded history (native mode resumes too).
    // Done last so it can't preempt the load_session_history call above.
    nativeSeededTabs.delete(activeTabId);
    // Resumed sessions already carry a persisted/derived title; don't AI-rename
    // them on the next assistant reply.
    aiTitleRefinedTabs.add(activeTabId);
    void Promise.resolve(
      invoke("clear_native_session", { tabId: activeTabId }),
    ).catch(() => {});
  },

  // ─── Tab Actions ───

  createTab: () => {
    log.debug("Creating new tab");
    const id = nextTabId();
    const state = get();
    const activeTab = state.tabMetaById[state.activeTabId];
    const projectPath =
      state.activeProjectPath ??
      useDocumentStore.getState().projectRoot ??
      null;
    // The stored Manvi id is the project's last conversation, which belongs
    // to another tab; a new tab starts its own.
    suppressManviResume.add(id);
    const newTab: TabMeta = {
      ...makeDefaultTabMeta(id, projectPath),
      providerKey:
        activeTab?.providerKey ??
        providerKeyForSelectedCredential(state.selectedProviderCredentialId),
    };
    const nextMessages: ClaudeStreamMessage[] = [];
    resetPendingToolsForTab(id, nextMessages);
    set((s) => ({
      tabOrder: [...s.tabOrder, id],
      tabMetaById: { ...s.tabMetaById, [id]: newTab },
      committedMessagesByTabId: {
        ...s.committedMessagesByTabId,
        [id]: nextMessages,
      },
      activeStreamByTabId: { ...s.activeStreamByTabId, [id]: null },
      activeTabId: id,
      activeProjectPath: projectPath,
      // Project new tab fields to top-level
      messages: nextMessages,
      sessionId: newTab.sessionId,
      isStreaming: newTab.isStreaming,
      streamingStartedAt: newTab.streamingStartedAt,
      streamingPhase: newTab.streamingPhase,
      error: newTab.error,
      totalInputTokens: newTab.totalInputTokens,
      totalOutputTokens: newTab.totalOutputTokens,
      selectedProviderCredentialId: selectedCredentialForProviderKey(
        newTab.providerKey,
      ),
    }));
    return id;
  },

  closeTab: (tabId: string) => {
    const state = get();
    const tab = state.tabMetaById[tabId];
    // Prevent closing a streaming tab
    if (tab?.isStreaming) return;
    // Prevent closing the last tab
    if (state.tabOrder.length <= 1) return;
    // Free the native runtime's conversation memory for this tab.
    nativeSeededTabs.delete(tabId);
    aiTitleRefinedTabs.delete(tabId);
    resetPendingToolsForTab(tabId);
    void Promise.resolve(invoke("clear_native_session", { tabId })).catch(
      () => {},
    );

    const idx = state.tabOrder.indexOf(tabId);
    if (idx === -1) return;

    const newTabOrder = state.tabOrder.filter((id) => id !== tabId);
    const { [tabId]: _removedMeta, ...newTabMetaById } = state.tabMetaById;
    const { [tabId]: _removedMsgs, ...newCommittedById } =
      state.committedMessagesByTabId;
    const { [tabId]: _removedStream, ...newActiveStreamById } =
      state.activeStreamByTabId;

    if (tabId === state.activeTabId) {
      // Switch to adjacent tab
      const newIdx = Math.min(idx, newTabOrder.length - 1);
      const newActiveId = newTabOrder[newIdx];
      const newActive = newTabMetaById[newActiveId];
      const newActiveMessages = newCommittedById[newActiveId] ?? EMPTY_MESSAGES;
      const nextSelectedProviderCredentialId =
        selectedCredentialForProviderKey(newActive.providerKey) ??
        CLAUDE_CODE_PROVIDER_ID;
      persistSelectedProviderCredentialId(nextSelectedProviderCredentialId);
      set({
        tabOrder: newTabOrder,
        tabMetaById: newTabMetaById,
        committedMessagesByTabId: newCommittedById,
        activeStreamByTabId: newActiveStreamById,
        activeTabId: newActive.id,
        activeProjectPath: newActive.projectPath,
        // Project new active tab
        messages: newActiveMessages,
        sessionId: newActive.sessionId,
        isStreaming: newActive.isStreaming,
        streamingStartedAt: newActive.streamingStartedAt,
        streamingPhase: newActive.streamingPhase,
        error: newActive.error,
        totalInputTokens: newActive.totalInputTokens,
        totalOutputTokens: newActive.totalOutputTokens,
        selectedProviderCredentialId: nextSelectedProviderCredentialId,
      });
    } else {
      set({
        tabOrder: newTabOrder,
        tabMetaById: newTabMetaById,
        committedMessagesByTabId: newCommittedById,
        activeStreamByTabId: newActiveStreamById,
      });
    }
  },

  setActiveTab: (tabId: string) => {
    const state = get();
    if (tabId === state.activeTabId) return;
    const targetTab = state.tabMetaById[tabId];
    if (!targetTab) return;
    const targetMessages =
      state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
    const nextSelectedProviderCredentialId =
      selectedCredentialForProviderKey(targetTab.providerKey) ??
      CLAUDE_CODE_PROVIDER_ID;
    persistSelectedProviderCredentialId(nextSelectedProviderCredentialId);

    // Project the target tab's fields to top-level
    set({
      activeTabId: tabId,
      activeProjectPath: targetTab.projectPath,
      messages: targetMessages,
      sessionId: targetTab.sessionId,
      isStreaming: targetTab.isStreaming,
      streamingStartedAt: targetTab.streamingStartedAt,
      streamingPhase: targetTab.streamingPhase,
      error: targetTab.error,
      totalInputTokens: targetTab.totalInputTokens,
      totalOutputTokens: targetTab.totalOutputTokens,
      selectedProviderCredentialId: nextSelectedProviderCredentialId,
    });
  },

  saveDraft: (tabId: string, draft: TabDraft) => {
    set((s) => applyTabMetaUpdate(s, tabId, { draft }));
  },

  // ─── Internal Actions (routed by explicit tabId) ───

  _appendMessage: (tabId: string, msg: ClaudeStreamMessage) => {
    let committedAssistant = false;
    set((state) => {
      const tab = state.tabMetaById[tabId];
      if (!tab) return {};

      const { input_tokens: inputDelta, output_tokens: outputDelta } =
        usageFromMessage(msg);
      const tokenUpdates =
        inputDelta > 0 || outputDelta > 0
          ? applyTabMetaUpdate(state, tabId, {
              totalInputTokens: tab.totalInputTokens + inputDelta,
              totalOutputTokens: tab.totalOutputTokens + outputDelta,
            })
          : {};

      // Route streaming_delta exclusively into the isolated per-tab stream
      // buffer so tabMetaById and committedMessagesByTabId stay untouched.
      if (msg.type === "assistant" && msg.subtype === "streaming_delta") {
        const existingStream = state.activeStreamByTabId[tabId];
        let nextStream: ClaudeStreamMessage;
        if (existingStream) {
          const existing = existingStream.message?.content ?? [];
          const incoming = msg.message?.content ?? [];
          if (incoming.length === 0) {
            return tokenUpdates;
          }
          nextStream = {
            ...existingStream,
            message: {
              ...existingStream.message,
              content: mergeStreamingContent(existing, incoming),
            },
          };
        } else {
          nextStream = msg;
        }
        return {
          ...tokenUpdates,
          activeStreamByTabId: {
            ...state.activeStreamByTabId,
            [tabId]: nextStream,
          },
        };
      }

      const existingCommitted =
        state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
      const existingStream = state.activeStreamByTabId[tabId];

      // streaming_final replaces the in-flight delta buffer and commits once.
      if (msg.type === "assistant" && msg.subtype === "streaming_final") {
        committedAssistant = true;
        const nextCommitted = [...existingCommitted, msg];
        updatePendingToolsForMessage(tabId, msg, nextCommitted);
        return {
          ...tokenUpdates,
          ...applyCommittedMessagesUpdate(state, tabId, nextCommitted),
          ...(existingStream != null
            ? {
                activeStreamByTabId: {
                  ...state.activeStreamByTabId,
                  [tabId]: null,
                },
              }
            : {}),
        };
      }

      // Any non-delta message flushes an unfinalized active stream first so
      // transcript ordering stays identical to the pre-normalized store.
      if (msg.type === "assistant") {
        committedAssistant = true;
      }
      const nextCommitted = existingStream
        ? [...existingCommitted, existingStream, msg]
        : [...existingCommitted, msg];
      if (existingStream) {
        updatePendingToolsForMessage(tabId, existingStream, nextCommitted);
      }
      updatePendingToolsForMessage(tabId, msg, nextCommitted);

      return {
        ...tokenUpdates,
        ...applyCommittedMessagesUpdate(state, tabId, nextCommitted),
        ...(existingStream != null
          ? {
              activeStreamByTabId: {
                ...state.activeStreamByTabId,
                [tabId]: null,
              },
            }
          : {}),
      };
    });

    // Best-effort AI title refinement: once a committed assistant reply has
    // landed for a tab, try to upgrade its heuristic title. Fires at most once
    // per tab (guarded inside the helper) and degrades silently.
    if (committedAssistant && !aiTitleRefinedTabs.has(tabId)) {
      void maybeRefineChatTitleWithAi(tabId);
    }
  },

  _setSessionId: (tabId: string, id: string) => {
    if (id.startsWith("manvi:")) {
      const state = get();
      const tab = state.tabMetaById[tabId];
      persistManviResume(tab?.projectPath ?? state.activeProjectPath, id);
    }
    set((state) => applyTabMetaUpdate(state, tabId, { sessionId: id }));
  },

  _setSessionTitle: (sessionId: string, title: string) => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    set((state) => {
      let nextTabMetaById: Record<string, TabMeta> | null = null;
      for (const id of state.tabOrder) {
        const tab = state.tabMetaById[id];
        if (
          tab &&
          tab.sessionId === sessionId &&
          tab.projectPath === state.activeProjectPath &&
          tab.title !== cleanTitle
        ) {
          if (!nextTabMetaById) {
            nextTabMetaById = { ...state.tabMetaById };
          }
          nextTabMetaById[id] = { ...tab, title: cleanTitle };
        }
      }
      return nextTabMetaById ? { tabMetaById: nextTabMetaById } : {};
    });
  },

  _setStreaming: (tabId: string, streaming: boolean) => {
    if (!streaming) {
      get()._clearStreamWatchdog(tabId);
    }
    set((state) => {
      const tab = state.tabMetaById[tabId];
      return applyTabMetaUpdate(state, tabId, {
        isStreaming: streaming,
        streamingStartedAt: streaming
          ? (tab?.streamingStartedAt ?? Date.now())
          : null,
        streamingPhase: streaming ? (tab?.streamingPhase ?? null) : null,
      });
    });
  },

  _setError: (tabId: string, error: string | null) => {
    set((state) => applyTabMetaUpdate(state, tabId, { error }));
  },

  _beginStreamWatchdog: (tabId) => {
    streamHasActivity.delete(tabId);
    get()._armStreamWatchdogInternal(tabId, "bootstrap");
  },

  _noteStreamActivity: (tabId, phase) => {
    const tab = get().tabMetaById[tabId];
    if (!tab?.isStreaming) return;
    streamHasActivity.add(tabId);
    const now = Date.now();
    const prevAt = streamLastActivityAt.get(tabId);
    streamLastActivityAt.set(tabId, now);
    // Only write to tabMetaById when streamingPhase actually changes so
    // same-phase heartbeats and text deltas never trigger metadata re-renders.
    if (phase && phase !== tab.streamingPhase) {
      set((state) =>
        applyTabMetaUpdate(state, tabId, { streamingPhase: phase }),
      );
    }
    const elapsedMs = tab.streamingStartedAt ? now - tab.streamingStartedAt : 0;
    log.debug("stream activity", {
      tab: tabId,
      phase: phase ?? tab.streamingPhase ?? "event",
      elapsedMs,
      sinceLastMs: prevAt ? now - prevAt : null,
    });
    get()._armStreamWatchdogInternal(tabId, "idle");
  },

  _armStreamWatchdogInternal: (tabId: string, mode: "bootstrap" | "idle") => {
    const now = Date.now();
    const hasPendingTools = getPendingToolUseIds(tabId).size > 0;
    const delay =
      mode === "bootstrap"
        ? STREAM_BOOTSTRAP_MS
        : hasPendingTools
          ? STREAM_TOOL_IDLE_MS
          : STREAM_IDLE_MS;
    const nextDeadline = now + delay;
    streamWatchdogDeadlines.set(tabId, nextDeadline);
    streamWatchdogMode.set(tabId, mode);

    const existingHandle = streamWatchdogs.get(tabId);
    const existingTarget = streamWatchdogTimerTarget.get(tabId);
    // Deadline-based scheduling: if a timer is already scheduled at or before
    // the new deadline, keep it running instead of resetting setTimeout on
    // every chunk. When it wakes up, it will check the updated deadline.
    if (
      existingHandle !== undefined &&
      existingTarget !== undefined &&
      existingTarget <= nextDeadline
    ) {
      return;
    }

    if (existingHandle !== undefined) {
      clearTimeout(existingHandle);
      streamWatchdogs.delete(tabId);
    }

    const scheduleTimer = (waitMs: number, targetAt: number) => {
      streamWatchdogTimerTarget.set(tabId, targetAt);
      const handle = setTimeout(
        () => {
          streamWatchdogs.delete(tabId);
          streamWatchdogTimerTarget.delete(tabId);
          const currentTab = get().tabMetaById[tabId];
          if (!currentTab?.isStreaming) {
            streamWatchdogDeadlines.delete(tabId);
            streamWatchdogMode.delete(tabId);
            streamHasActivity.delete(tabId);
            return;
          }
          const fireNow = Date.now();
          const deadline = streamWatchdogDeadlines.get(tabId);
          if (deadline !== undefined && deadline > fireNow) {
            scheduleTimer(deadline - fireNow, deadline);
            return;
          }
          const activeMode = streamWatchdogMode.get(tabId) ?? mode;
          const pendingToolsNow = getPendingToolUseIds(tabId).size > 0;
          streamWatchdogDeadlines.delete(tabId);
          streamWatchdogMode.delete(tabId);
          streamHasActivity.delete(tabId);
          const lastAt = streamLastActivityAt.get(tabId);
          log.warn(`stream watchdog tripped for tab ${tabId} (${activeMode})`, {
            pendingTools: pendingToolsNow,
            elapsedMs: currentTab.streamingStartedAt
              ? fireNow - currentTab.streamingStartedAt
              : null,
            lastActivityMs: lastAt ? fireNow - lastAt : null,
          });
          streamLastActivityAt.delete(tabId);
          get()._stopStreaming(tabId, {
            error: STREAM_STALLED_ERROR,
            stopBackend: true,
            reconcileTools: true,
          });
        },
        Math.max(0, waitMs),
      );
      streamWatchdogs.set(tabId, handle);
    };

    scheduleTimer(delay, nextDeadline);
  },

  _clearStreamWatchdog: (tabId) => {
    const handle = streamWatchdogs.get(tabId);
    if (handle !== undefined) {
      clearTimeout(handle);
      streamWatchdogs.delete(tabId);
    }
    streamWatchdogDeadlines.delete(tabId);
    streamWatchdogTimerTarget.delete(tabId);
    streamWatchdogMode.delete(tabId);
    streamHasActivity.delete(tabId);
  },

  _stopStreaming: (tabId, options = {}) => {
    const {
      error,
      stopBackend = false,
      reconcileTools = false,
      clearSemantic = true,
    } = options;
    get()._clearStreamWatchdog(tabId);
    streamLastActivityAt.delete(tabId);

    // Flush any in-flight streaming delta into committedMessagesByTabId before
    // reconciling tools or marking the turn complete so downstream consumers
    // (handleComplete, completeSemanticTurn) observe the full transcript.
    if (get().activeStreamByTabId[tabId] != null) {
      set((state) => {
        const activeStream = state.activeStreamByTabId[tabId];
        if (!activeStream) return {};
        const existingCommitted =
          state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
        const nextCommitted = [...existingCommitted, activeStream];
        updatePendingToolsForMessage(tabId, activeStream, nextCommitted);
        return {
          ...applyCommittedMessagesUpdate(state, tabId, nextCommitted),
          activeStreamByTabId: {
            ...state.activeStreamByTabId,
            [tabId]: null,
          },
        };
      });
    }

    if (reconcileTools) {
      const pending = Array.from(getPendingToolUseIds(tabId));
      for (const toolUseId of pending) {
        get()._appendMessage(tabId, {
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: "(cancelled)",
                is_error: true,
              },
            ],
          },
        });
      }
    }

    set((state) =>
      applyTabMetaUpdate(state, tabId, {
        isStreaming: false,
        streamingStartedAt: null,
        streamingPhase: null,
        ...(error !== undefined ? { error } : {}),
      }),
    );

    if (error) {
      const state = get();
      const tab = state.tabMetaById[tabId];
      const committed = state.committedMessagesByTabId[tabId] ?? EMPTY_MESSAGES;
      const lastUserIdx = findLastUserMessageIndex(committed);
      const lastUser = lastUserIdx >= 0 ? committed[lastUserIdx] : null;
      const prompt =
        lastUser?.type === "user" ? recoverPromptFromUserMessage(lastUser) : "";
      if (prompt && tab && !tab.draft.input.trim()) {
        set((s) => ({
          ...applyTabMetaUpdate(s, tabId, {
            draft: { ...tab.draft, input: prompt },
          }),
          ...(tabId === s.activeTabId ? { pendingComposerInput: prompt } : {}),
        }));
      }
    }

    if (clearSemantic) {
      clearSemanticTurn(tabId);
    }

    if (stopBackend) {
      void killStreamBackend(tabId, useSettingsStore.getState().agentBackend);
    }
  },
}));
