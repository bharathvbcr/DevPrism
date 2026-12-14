import {
  type CSSProperties,
  type FC,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowUpIcon,
  SquareIcon,
  XIcon,
  FileTextIcon,
  FileCodeIcon,
  FileIcon,
  ImageIcon,
  FileSpreadsheetIcon,
  PaperclipIcon,
  ZapIcon,
  CheckIcon,
  ChevronDownIcon,
  SparklesIcon,
  RabbitIcon,
  PlusIcon,
  Trash2Icon,
  Loader2Icon,
  CornerDownRightIcon,
  ListEndIcon,
  CommandIcon,
  AtSignIcon,
  WandSparklesIcon,
  RefreshCwIcon,
} from "lucide-react";
import { toast } from "sonner";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { writeFile, mkdir, exists, remove } from "@tauri-apps/plugin-fs";
import { join, tempDir } from "@tauri-apps/api/path";
import { invoke } from "@tauri-apps/api/core";
import {
  CLAUDE_CODE_PROVIDER_ID,
  loadSelectedProviderCredentialId,
  offsetToLineCol,
  type PromptContextOverride,
  type QueuedGuidance,
  useClaudeChatStore,
} from "@/stores/claude-chat-store";
import {
  useClaudeSetupStore,
  type OpenAiCompatibleCredentialInfo,
} from "@/stores/claude-setup-store";
import {
  type ProjectFileMeta,
  useProjectFilesMeta,
} from "@/stores/document-selectors";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
  AGENT_BACKENDS,
  type AgentBackend,
  backendUsesNativeRuntime,
  GROQ_DEFAULT_MODEL,
  isCursorCliBackend,
  isNativeApiBackend,
  isNativeGroqBackend,
  isNativeOllamaBackend,
} from "@/lib/agent-backend";
import {
  useBackendAvailability,
  type BackendAvailabilityStatus,
} from "@/lib/backend-availability";
import { getUniqueTargetName } from "@/lib/tauri/fs";
import {
  getBackendIconSrc,
  getProviderDisplayName,
  getProviderIconSrc,
} from "@/lib/provider-icons";
import { isTextContent } from "@/lib/tauri/fs";
import {
  getModelCapabilities,
  isChatModelOption,
  modelInfoId,
  type OpenAiCompatibleModelInfo,
  rememberModelListCapabilityMetadata,
} from "@/lib/model-capabilities";
import { ModelCapabilityBadges } from "@/components/model-capability-badges";
import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import { ClaudeSetup } from "@/components/claude-setup";
import { CursorSetup } from "@/components/cursor-setup";
import { GroqSetup } from "@/components/groq-setup";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { recordPersonalizationEvent } from "@/lib/personalization";
import { SlashCommandPicker, type SlashCommand } from "./slash-command-picker";
import { ChatSpaceSuggestions } from "./chat-space-suggestions";
import { ChatFollowUpSuggestions } from "./chat-follow-up-suggestions";
import { ContextUsageIndicator } from "./context-usage-indicator";
import { createLogger } from "@/lib/debug/logger";
import { CHAT_DRAWER_FOCUS_COMPOSER_EVENT } from "@/lib/chat-drawer-events";
import { OLLAMA_REFRESH_EVENT } from "@/lib/ollama-events";
import {
  formatOllamaModelSize,
  getOllamaBaseUrl,
  listOllamaModels,
  resolveNativeOllamaModel,
  resolveOllamaCapabilities,
  resolveOllamaCredential,
  type OllamaModelInfo,
} from "@/lib/ollama";
import { useOllamaStatus } from "@/hooks/use-ollama-status";
import {
  useOllamaModelCapabilities,
  useOllamaModelsCapabilities,
} from "@/hooks/use-ollama-model-capabilities";
import { OllamaModelBadges } from "@/components/ollama-model-badges";
import { OllamaSetupHints } from "@/components/ollama-setup-hints";
import { Skeleton } from "@/components/ui/skeleton";
import {
  canUseAiAssist,
  fetchPredictiveContinuation,
  improvePrompt,
} from "@/lib/ai-assist";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";
import { useGroqSetupStore } from "@/stores/groq-setup-store";
import { scratchSuffix } from "@/lib/unique-id";

const log = createLogger("chat-composer");
const EMPTY_GUIDANCE: QueuedGuidance[] = [];

// Re-export for other modules
export type { SlashCommand };

interface PinnedContext {
  label: string;
  filePath: string;
  selectedText: string;
  imageDataUrl?: string; // thumbnail for captured images
  isTemporary?: boolean;
}

function pastedFileExtension(file: File) {
  const namedExt = file.name.split(".").pop()?.trim().toLowerCase();
  if (namedExt && namedExt !== file.name.toLowerCase()) return namedExt;
  return file.type.split("/")[1]?.split("+")[0] || "png";
}

function safePastedFileName(file: File, index: number) {
  const ext = pastedFileExtension(file).replace(/[^a-z0-9]/g, "") || "png";
  const base =
    file.name && file.name !== "image.png"
      ? file.name.replace(/\.[^.]+$/, "")
      : `paste-${scratchSuffix()}-${index + 1}`;
  return `${base.replace(/[^a-zA-Z0-9._-]/g, "_")}.${ext}`;
}

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Read failed"));
    reader.readAsDataURL(file);
  });
}

function temporaryFilePaths(contexts: PinnedContext[]) {
  return contexts
    .filter((context) => context.isTemporary)
    .map((context) => context.filePath);
}

async function cleanupTemporaryFilePaths(paths: string[] | undefined) {
  if (!paths?.length) return;
  await Promise.all(
    paths.map(async (path) => {
      try {
        await remove(path);
      } catch (err) {
        log.warn("Failed to remove temporary pasted file", {
          path,
          error: String(err),
        });
      }
    }),
  );
}

function cleanupTemporaryPinnedContext(context: PinnedContext) {
  if (!context.isTemporary) return;
  void cleanupTemporaryFilePaths([context.filePath]);
}

function pinnedContextDedupKey(context: PinnedContext) {
  return context.isTemporary
    ? `temporary:${context.filePath}`
    : `label:${context.label}`;
}

function appendUniquePinnedContexts(
  current: PinnedContext[],
  next: PinnedContext[],
) {
  const seen = new Set(current.map(pinnedContextDedupKey));
  const unique = next.filter((context) => {
    const key = pinnedContextDedupKey(context);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...current, ...unique];
}

function isPdfPath(path: string) {
  return path.toLowerCase().endsWith(".pdf");
}

function getFileIcon(file: ProjectFileMeta | ProjectFile) {
  if (file.type === "image")
    return <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  if (file.type === "pdf")
    return (
      <FileSpreadsheetIcon className="size-3.5 shrink-0 text-muted-foreground" />
    );
  if (file.type === "style")
    return <FileCodeIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  if (file.type === "other")
    return <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  return <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

function formatGuidanceText(guidance: QueuedGuidance) {
  return guidance.contextOverride?.label
    ? `${guidance.contextOverride.label} - ${guidance.prompt}`
    : guidance.prompt;
}

type EffortLevel = "low" | "medium" | "high";
const EFFORT_LEVELS: EffortLevel[] = ["low", "medium", "high"];

function effortShortLabel(level: EffortLevel) {
  return level === "low" ? "L" : level === "medium" ? "M" : "H";
}

function effortFullLabel(level: EffortLevel) {
  return level.charAt(0).toUpperCase() + level.slice(1);
}

function formatPinnedLabel(label: string) {
  if (!label.startsWith("@")) return label;
  const pathPart = label.slice(1).replace(/:\d+:\d+-\d+:\d+$/, "");
  const fileName = pathPart.split("/").pop() || pathPart;
  return label.includes(":") ? `${fileName} · selection` : fileName;
}

const PINNED_CONTEXT_COLLAPSE_LIMIT = 3;

function claudeModelDisplayName(model: string) {
  switch (model) {
    case "sonnet":
      return "Sonnet";
    case "opus":
      return "Opus";
    case "haiku":
      return "Haiku";
    case "opusplan":
      return "Opus Plan";
    default:
      return model;
  }
}

function EffortControls({
  effortLevel,
  setEffortLevel,
}: {
  effortLevel: EffortLevel;
  setEffortLevel: (level: EffortLevel) => void;
}) {
  return (
    <>
      <div className="my-1 border-border border-t" />
      <div className="px-2 py-1 font-medium text-muted-foreground text-xs">
        Effort
      </div>
      <div className="flex gap-1 px-2 pb-2">
        {EFFORT_LEVELS.map((level) => (
          <button
            key={level}
            className={cn(
              "flex-1 rounded-md py-1 text-center font-medium text-xs transition-colors",
              effortLevel === level
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground hover:bg-muted/80",
            )}
            title={`${effortFullLabel(level)} effort`}
            onClick={() => setEffortLevel(level)}
          >
            {effortFullLabel(level)}
          </button>
        ))}
      </div>
    </>
  );
}

const ChatComposerInner: FC<{ isOpen?: boolean }> = ({ isOpen }) => {
  const sendPrompt = useClaudeChatStore((s) => s.sendPrompt);
  const setChatError = useClaudeChatStore((s) => s._setError);
  const queueGuidance = useClaudeChatStore((s) => s.queueGuidance);
  const cancelExecution = useClaudeChatStore((s) => s.cancelExecution);
  const removeQueuedGuidance = useClaudeChatStore(
    (s) => s.removeQueuedGuidance,
  );
  const forceQueuedGuidanceNow = useClaudeChatStore(
    (s) => s.forceQueuedGuidanceNow,
  );
  const isStreaming = useClaudeChatStore((s) => s.isStreaming);
  const selectedModel = useClaudeChatStore((s) => s.selectedModel);
  const setSelectedModel = useClaudeChatStore((s) => s.setSelectedModel);
  const selectedProviderCredentialId = useClaudeChatStore(
    (s) => s.selectedProviderCredentialId,
  );
  const setSelectedProviderCredentialId = useClaudeChatStore(
    (s) => s.setSelectedProviderCredentialId,
  );
  const selectedProviderModels = useClaudeChatStore(
    (s) => s.selectedProviderModels,
  );
  const setSelectedProviderModel = useClaudeChatStore(
    (s) => s.setSelectedProviderModel,
  );
  const effortLevel = useClaudeChatStore((s) => s.effortLevel);
  const setEffortLevel = useClaudeChatStore((s) => s.setEffortLevel);
  const activeTabId = useClaudeChatStore((s) => s.activeTabId);
  const queuedGuidance = useClaudeChatStore(
    (s) =>
      s.tabs.find((tab) => tab.id === s.activeTabId)?.queuedGuidance ??
      EMPTY_GUIDANCE,
  );
  const visibleQueuedGuidance = useMemo(
    () => queuedGuidance.filter((guidance) => !guidance.displayedInChat),
    [queuedGuidance],
  );
  const openAiCredentials = useClaudeSetupStore((s) => s.openAiCredentials);
  const activeOpenAiCredentialId = useClaudeSetupStore(
    (s) => s.activeOpenAiCredentialId,
  );
  const providerKind = useClaudeSetupStore((s) => s.providerKind);
  const setupStatus = useClaudeSetupStore((s) => s.status);
  const claudeProviderConfigured = useClaudeSetupStore(
    (s) => s.claudeProviderConfigured,
  );
  const deleteApiCredential = useClaudeSetupStore((s) => s.deleteApiCredential);
  const configuredOpenAiCredential =
    selectedProviderCredentialId &&
    selectedProviderCredentialId !== CLAUDE_CODE_PROVIDER_ID
      ? (openAiCredentials.find(
          (credential) => credential.id === selectedProviderCredentialId,
        ) ?? null)
      : null;
  const fallbackProviderCredential =
    (activeOpenAiCredentialId
      ? openAiCredentials.find(
          (credential) => credential.id === activeOpenAiCredentialId,
        )
      : null) ??
    openAiCredentials[0] ??
    null;
  const showClaudeProvider =
    claudeProviderConfigured ||
    (openAiCredentials.length === 0 && setupStatus !== "checking");
  const selectedProviderCredential =
    configuredOpenAiCredential ??
    (!showClaudeProvider ? fallbackProviderCredential : null);
  const agentBackend = useSettingsStore((s) => s.agentBackend);
  const setAgentBackend = useSettingsStore((s) => s.setAgentBackend);
  const isNativeOllama = isNativeOllamaBackend(agentBackend);
  const isNativeGroq = isNativeGroqBackend(agentBackend);
  const isNativeApi = isNativeApiBackend(agentBackend);
  const isCursorCli = isCursorCliBackend(agentBackend);
  const nativeGroqModel = useSettingsStore((s) => s.nativeGroqModel);
  const nativeOllamaModel = useSettingsStore((s) => s.nativeOllamaModel);
  const setNativeOllamaModel = useSettingsStore((s) => s.setNativeOllamaModel);
  const nativeNumCtx = useSettingsStore((s) => s.nativeNumCtx);
  const nativeTemperature = useSettingsStore((s) => s.nativeTemperature);
  const aiChatGhostText = useSettingsStore((s) => s.aiChatGhostText);
  const aiPromptImprove = useSettingsStore((s) => s.aiPromptImprove);
  const aiAssistEnabled = useSettingsStore((s) => s.aiAssistEnabled);
  const claudeProviderActive =
    showClaudeProvider && !selectedProviderCredential;
  const providerSelectionReady =
    backendUsesNativeRuntime(agentBackend) ||
    isCursorCli ||
    claudeProviderActive ||
    !!selectedProviderCredential;
  const selectedProviderModel = selectedProviderCredential
    ? selectedProviderModels[selectedProviderCredential.id] ||
      selectedProviderCredential.model
    : null;
  const directProviderModel =
    selectedProviderModel || selectedProviderCredential?.model || "Provider";
  const ollamaCredential = useMemo(
    () =>
      resolveOllamaCredential(openAiCredentials, selectedProviderCredentialId),
    [openAiCredentials, selectedProviderCredentialId],
  );
  const effectiveOllamaModel = useMemo(
    () =>
      resolveNativeOllamaModel({
        nativeOllamaModel,
        ollamaCredential,
        providerModels: selectedProviderModels,
      }),
    [nativeOllamaModel, ollamaCredential, selectedProviderModels],
  );
  const ollamaBaseUrl = getOllamaBaseUrl(ollamaCredential);
  const {
    status: ollamaStatus,
    loading: ollamaStatusLoading,
    error: ollamaStatusError,
    refresh: refreshOllamaStatus,
  } = useOllamaStatus(
    ollamaBaseUrl,
    // Always poll so the Agent switcher can show Ollama readiness.
    true,
    isStreaming ? 8_000 : isNativeOllama ? 30_000 : 60_000,
  );
  const backendAvailability = useBackendAvailability({
    ollamaConnected: ollamaStatus?.connected ?? null,
    ollamaChatModels: ollamaStatus?.chatModels ?? 0,
    ollamaLoading: ollamaStatusLoading && !ollamaStatus,
  });
  const cursorIconSrc = getBackendIconSrc("cursor-cli");
  const checkCursorStatus = useCursorSetupStore((s) => s.checkStatus);
  const checkGroqStatus = useGroqSetupStore((s) => s.checkStatus);

  useEffect(() => {
    if (!isNativeOllama) return;
    const onRefresh = () => void refreshOllamaStatus();
    window.addEventListener(OLLAMA_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(OLLAMA_REFRESH_EVENT, onRefresh);
  }, [isNativeOllama, refreshOllamaStatus]);
  const { capabilities: selectedModelCapabilities } =
    useOllamaModelCapabilities(
      effectiveOllamaModel,
      ollamaBaseUrl,
      isNativeOllama,
    );
  const selectedResolvedCaps = effectiveOllamaModel
    ? resolveOllamaCapabilities(effectiveOllamaModel, selectedModelCapabilities)
    : null;
  const chatOnlyMode = Boolean(
    isNativeOllama &&
      effectiveOllamaModel &&
      selectedResolvedCaps &&
      !selectedResolvedCaps.tools,
  );
  const ollamaToolsWarning = chatOnlyMode
    ? selectedResolvedCaps?.source === "api"
      ? `Chat-only mode — ${effectiveOllamaModel} cannot run file tools. Switch to llama3.2, qwen2.5, or mistral-nemo for agent edits.`
      : `${effectiveOllamaModel} may not support tools — running in chat-only mode until you pick a tools-capable model.`
    : null;
  const ollamaIconSrc = getProviderIconSrc({
    label: "Ollama",
    baseUrl: ollamaBaseUrl,
  });
  const ollamaDisplayName = ollamaCredential
    ? getProviderDisplayName({
        label: ollamaCredential.label,
        baseUrl: ollamaCredential.base_url,
        model: ollamaCredential.model,
      })
    : "Ollama";
  const chatModelLabel = isNativeOllama
    ? effectiveOllamaModel || "Auto"
    : isNativeGroq
      ? nativeGroqModel || GROQ_DEFAULT_MODEL
      : isNativeApi
        ? nativeGroqModel ||
          selectedProviderModel ||
          selectedProviderCredential?.model ||
          "Provider"
        : directProviderModel;
  const selectedProviderSupportsVision = isNativeOllama
    ? effectiveOllamaModel
      ? resolveOllamaCapabilities(
          effectiveOllamaModel,
          selectedModelCapabilities,
        ).vision
      : true
    : selectedProviderCredential
      ? getModelCapabilities({
          label: selectedProviderCredential.label,
          baseUrl: selectedProviderCredential.base_url,
          model: directProviderModel,
        }).vision
      : true;
  const selectedProviderDisplayName = selectedProviderCredential
    ? getProviderDisplayName({
        label: selectedProviderCredential.label,
        baseUrl: selectedProviderCredential.base_url,
        model: selectedProviderCredential.model,
      })
    : "Provider";
  const selectedProviderIconSrc = selectedProviderCredential
    ? getProviderIconSrc({
        label: selectedProviderCredential.label,
        baseUrl: selectedProviderCredential.base_url,
        model: selectedProviderCredential.model,
      })
    : null;
  const claudeCodeIconSrc = getProviderIconSrc({ label: "Anthropic" });
  const [providerModelOptions, setProviderModelOptions] = useState<
    Record<string, string[]>
  >({});
  const [providerModelLoadingId, setProviderModelLoadingId] = useState<
    string | null
  >(null);
  const [providerModelError, setProviderModelError] = useState<string | null>(
    null,
  );
  const [ollamaModels, setOllamaModels] = useState<OllamaModelInfo[]>([]);
  const [ollamaModelsLoading, setOllamaModelsLoading] = useState(false);
  const [ollamaModelsError, setOllamaModelsError] = useState<string | null>(
    null,
  );
  const [providerSetupOpen, setProviderSetupOpen] = useState(false);
  const [cursorSetupOpen, setCursorSetupOpen] = useState(false);
  const [groqSetupOpen, setGroqSetupOpen] = useState(false);
  const [ollamaSetupOpen, setOllamaSetupOpen] = useState(false);
  const [providerDeleteTarget, setProviderDeleteTarget] =
    useState<OpenAiCompatibleCredentialInfo | null>(null);
  const [providerDeleteError, setProviderDeleteError] = useState<string | null>(
    null,
  );
  const [deletingProviderId, setDeletingProviderId] = useState<string | null>(
    null,
  );
  const [input, setInput] = useState("");
  const hasInput = input.trim().length > 0;
  const [composerFocused, setComposerFocused] = useState(false);
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hadStoredProviderSelectionRef = useRef(
    loadSelectedProviderCredentialId() !== null,
  );
  const initialProviderSyncDoneRef = useRef(false);

  // Ghost-text predictive completion state
  const [ghostText, setGhostText] = useState("");
  const ghostMirrorRef = useRef<HTMLDivElement>(null);
  const ghostDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ghostRequestIdRef = useRef(0);

  // "Improve my prompt" state
  const [improvingPrompt, setImprovingPrompt] = useState(false);
  const [promptImproveError, setPromptImproveError] = useState<string | null>(
    null,
  );

  // Model picker state
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const modelPickerRequestId = useClaudeChatStore(
    (s) => s.modelPickerRequestId,
  );

  useEffect(() => {
    if (!modelPickerOpen) return;
    void checkCursorStatus();
    void checkGroqStatus();
  }, [modelPickerOpen, checkCursorStatus, checkGroqStatus]);

  const openBackendSetup = useCallback((backend: AgentBackend) => {
    setModelPickerOpen(false);
    switch (backend) {
      case "claude-code":
      case "native-api":
        setProviderSetupOpen(true);
        break;
      case "cursor-cli":
        setCursorSetupOpen(true);
        break;
      case "native-groq":
        setGroqSetupOpen(true);
        break;
      case "native-ollama":
        setOllamaSetupOpen(true);
        break;
    }
  }, []);

  const selectAgentBackend = useCallback(
    (backend: AgentBackend, status: BackendAvailabilityStatus) => {
      if (isStreaming || status !== "ready") return;
      setAgentBackend(backend);
      // Keep the picker open so provider/model columns re-render for the new backend.
    },
    [isStreaming, setAgentBackend],
  );

  const chatOllamaModelNames = useMemo(
    () =>
      ollamaModels
        .filter((model) => model.chatCapable)
        .map((model) => model.name),
    [ollamaModels],
  );
  const { capabilitiesByModel: ollamaCapabilitiesByModel } =
    useOllamaModelsCapabilities(
      chatOllamaModelNames,
      ollamaBaseUrl,
      isNativeOllama && modelPickerOpen,
    );
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const providerModelListRef = useRef<HTMLDivElement>(null);
  const providerModelItemRefs = useRef<
    Record<string, HTMLButtonElement | null>
  >({});
  const [pickerPos, setPickerPos] = useState<{ left: number; bottom: number }>({
    left: 0,
    bottom: 0,
  });

  // Recalculate popup position when it opens
  useLayoutEffect(() => {
    if (!modelPickerOpen || !modelButtonRef.current) return;
    const rect = modelButtonRef.current.getBoundingClientRect();
    const nextLeft = rect.left;
    const nextBottom = window.innerHeight - rect.top + 4;
    setPickerPos((prev) =>
      prev.left === nextLeft && prev.bottom === nextBottom
        ? prev
        : { left: nextLeft, bottom: nextBottom },
    );
    // Move focus into the menu on open so keyboard/AT users land inside it and
    // Escape can restore focus to the trigger.
    modelPickerRef.current?.focus();
  }, [modelPickerOpen]);

  useEffect(() => {
    if (modelPickerRequestId > 0) {
      setModelPickerOpen(true);
    }
  }, [modelPickerRequestId]);

  useEffect(() => {
    if (
      !initialProviderSyncDoneRef.current &&
      setupStatus !== "checking" &&
      setupStatus !== "error"
    ) {
      initialProviderSyncDoneRef.current = true;
      if (
        !hadStoredProviderSelectionRef.current &&
        providerKind === "openai-compatible" &&
        fallbackProviderCredential &&
        selectedProviderCredentialId !== fallbackProviderCredential.id
      ) {
        setSelectedProviderCredentialId(fallbackProviderCredential.id);
        return;
      }
    }

    const selectedOpenAiCredentialMissing =
      selectedProviderCredentialId &&
      selectedProviderCredentialId !== CLAUDE_CODE_PROVIDER_ID &&
      !openAiCredentials.some(
        (credential) => credential.id === selectedProviderCredentialId,
      );
    const selectedClaudeUnavailable =
      selectedProviderCredentialId === CLAUDE_CODE_PROVIDER_ID &&
      !showClaudeProvider;
    const noProviderSelected =
      !selectedProviderCredentialId && !showClaudeProvider;

    if (
      selectedOpenAiCredentialMissing ||
      selectedClaudeUnavailable ||
      noProviderSelected
    ) {
      setSelectedProviderCredentialId(
        fallbackProviderCredential?.id ??
          (showClaudeProvider ? CLAUDE_CODE_PROVIDER_ID : null),
      );
    }
  }, [
    fallbackProviderCredential?.id,
    openAiCredentials,
    providerKind,
    selectedProviderCredentialId,
    setSelectedProviderCredentialId,
    setupStatus,
    showClaudeProvider,
  ]);

  const handleDeleteProviderCredential = useCallback(
    async (credentialId: string) => {
      if (deletingProviderId) return;

      const remainingCredentials = openAiCredentials.filter(
        (credential) => credential.id !== credentialId,
      );
      const deletingSelected =
        selectedProviderCredentialId === credentialId ||
        selectedProviderCredential?.id === credentialId;

      setDeletingProviderId(credentialId);
      setProviderDeleteError(null);
      try {
        const success = await deleteApiCredential(credentialId);
        if (!success) {
          setProviderDeleteError("Failed to delete this provider.");
          return;
        }

        setProviderModelOptions((prev) => {
          const next = { ...prev };
          delete next[credentialId];
          return next;
        });

        if (deletingSelected) {
          const nextCredential = remainingCredentials[0] ?? null;
          if (nextCredential) {
            setSelectedProviderCredentialId(nextCredential.id);
          } else {
            setSelectedProviderCredentialId(CLAUDE_CODE_PROVIDER_ID);
          }
        }
        setProviderDeleteTarget(null);
      } finally {
        setDeletingProviderId(null);
      }
    },
    [
      deleteApiCredential,
      deletingProviderId,
      openAiCredentials,
      selectedProviderCredential?.id,
      selectedProviderCredentialId,
      setSelectedProviderCredentialId,
    ],
  );

  useEffect(() => {
    if (!modelPickerOpen || !selectedProviderCredential) return;

    const credentialId = selectedProviderCredential.id;
    if (providerModelOptions[credentialId]) return;

    let cancelled = false;
    setProviderModelLoadingId(credentialId);
    setProviderModelError(null);

    invoke<Array<string | OpenAiCompatibleModelInfo>>(
      "list_openai_compatible_credential_models",
      {
        credentialId,
      },
    )
      .then((models) => {
        if (cancelled) return;
        rememberModelListCapabilityMetadata(
          selectedProviderCredential.base_url,
          models,
        );
        const modelIds = models
          .filter((model) =>
            isChatModelOption({
              label: selectedProviderCredential.label,
              baseUrl: selectedProviderCredential.base_url,
              model: modelInfoId(model),
              metadata: typeof model === "string" ? undefined : model.metadata,
            }),
          )
          .map(modelInfoId);
        const options = Array.from(new Set(modelIds.filter(Boolean)));
        if (
          selectedProviderCredential.model &&
          !options.includes(selectedProviderCredential.model)
        ) {
          options.push(selectedProviderCredential.model);
        }
        setProviderModelOptions((prev) => ({
          ...prev,
          [credentialId]: options,
        }));
      })
      .catch((err: any) => {
        if (cancelled) return;
        setProviderModelError(err?.message || String(err));
        setProviderModelOptions((prev) => ({
          ...prev,
          [credentialId]: [selectedProviderCredential.model].filter(Boolean),
        }));
      })
      .finally(() => {
        if (!cancelled) {
          setProviderModelLoadingId(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [modelPickerOpen, providerModelOptions, selectedProviderCredential]);

  const loadOllamaModels = useCallback(async () => {
    setOllamaModelsLoading(true);
    setOllamaModelsError(null);
    try {
      const models = await listOllamaModels(ollamaBaseUrl);
      setOllamaModels(models);
    } catch (err: unknown) {
      setOllamaModels([]);
      setOllamaModelsError(err instanceof Error ? err.message : String(err));
    } finally {
      setOllamaModelsLoading(false);
    }
  }, [ollamaBaseUrl]);

  useEffect(() => {
    if (!modelPickerOpen || !isNativeOllama) return;
    void loadOllamaModels();
  }, [loadOllamaModels, modelPickerOpen, isNativeOllama]);

  const refreshOllamaModels = useCallback(() => {
    void refreshOllamaStatus();
    void loadOllamaModels();
  }, [loadOllamaModels, refreshOllamaStatus]);

  // Pinned contexts — supports multiple files/selections
  const [pinnedContexts, setPinnedContexts] = useState<PinnedContext[]>([]);
  const hasPinnedImages = pinnedContexts.some(
    (context) => context.imageDataUrl,
  );
  const imageCompatibilityError =
    selectedProviderCredential &&
    hasPinnedImages &&
    !selectedProviderSupportsVision
      ? `${selectedProviderDisplayName} ${directProviderModel} does not support image input. Remove the pasted image or switch to a vision-capable model.`
      : null;

  useEffect(() => {
    if (imageCompatibilityError) {
      setChatError(activeTabId, imageCompatibilityError);
    }
  }, [activeTabId, imageCompatibilityError, setChatError]);

  // File drop state
  const [isDragOver, setIsDragOver] = useState(false);

  // @ mention state
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<ProjectFileMeta[]>([]);
  const mentionRef = useRef<HTMLDivElement>(null);

  // / slash command state
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [activeSlashOptionId, setActiveSlashOptionId] = useState<string | null>(
    null,
  );
  const slashSelectedRef = useRef(false); // true after user picks a command — suppresses re-open

  useEffect(() => {
    if (slashQuery === null) {
      setActiveSlashOptionId(null);
    }
  }, [slashQuery]);

  // Keep refs to latest input/pinnedContexts so the tab-switch effect can
  // save the draft without depending on these values (which would cause loops).
  const inputRef = useRef(input);
  inputRef.current = input;
  const pinnedContextsRef = useRef(pinnedContexts);
  pinnedContextsRef.current = pinnedContexts;

  // Save draft to previous tab, restore draft from new tab
  const prevTabIdRef = useRef(activeTabId);
  useEffect(() => {
    const prevTabId = prevTabIdRef.current;
    if (prevTabId !== activeTabId) {
      // Save current input to the *previous* tab's draft (using refs for latest values)
      useClaudeChatStore.getState().saveDraft(prevTabId, {
        input: inputRef.current,
        pinnedContexts: pinnedContextsRef.current,
      });
    }
    prevTabIdRef.current = activeTabId;

    // Restore draft from the new active tab
    const tab = useClaudeChatStore
      .getState()
      .tabs.find((t) => t.id === activeTabId);
    const draft = tab?.draft;
    setInput(draft?.input ?? "");
    setPinnedContexts(draft?.pinnedContexts ?? []);
    setMentionQuery(null);
    setSlashQuery(null);
    setPinnedExpanded(false);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [activeTabId]);

  // Autosave draft while typing so tab switches and accidental closes keep work.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      useClaudeChatStore.getState().saveDraft(activeTabId, {
        input: inputRef.current,
        pinnedContexts: pinnedContextsRef.current,
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [activeTabId, input, pinnedContexts]);

  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const composerRef = useRef<HTMLDivElement>(null);

  // Watch selection changes to auto-pin context
  const selectionRange = useDocumentStore((s) => s.selectionRange);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  const files = useProjectFilesMeta();
  const importFiles = useDocumentStore((s) => s.importFiles);
  const refreshFiles = useDocumentStore((s) => s.refreshFiles);
  const projectRoot = useDocumentStore((s) => s.projectRoot);

  // Consume pending attachments from external sources (e.g. PDF capture)
  const pendingAttachments = useClaudeChatStore((s) => s.pendingAttachments);
  const consumePendingAttachments = useClaudeChatStore(
    (s) => s.consumePendingAttachments,
  );
  const pendingPinnedContextRemovalLabels = useClaudeChatStore(
    (s) => s.pendingPinnedContextRemovalLabels,
  );
  const consumePendingPinnedContextRemovals = useClaudeChatStore(
    (s) => s.consumePendingPinnedContextRemovals,
  );

  const pendingComposerFocus = useClaudeChatStore(
    (s) => s.pendingComposerFocus,
  );
  const consumePendingComposerFocus = useClaudeChatStore(
    (s) => s.consumePendingComposerFocus,
  );

  // Focus textarea when the drawer opens
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (isOpen && !prevOpenRef.current) {
      setTimeout(() => textareaRef.current?.focus(), 0);
    }
    prevOpenRef.current = !!isOpen;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !pendingComposerFocus) return;
    consumePendingComposerFocus();
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [isOpen, pendingComposerFocus, consumePendingComposerFocus]);

  useEffect(() => {
    const focusComposer = () => {
      setTimeout(() => textareaRef.current?.focus(), 0);
    };
    window.addEventListener(CHAT_DRAWER_FOCUS_COMPOSER_EVENT, focusComposer);
    return () => {
      window.removeEventListener(
        CHAT_DRAWER_FOCUS_COMPOSER_EVENT,
        focusComposer,
      );
    };
  }, []);

  useEffect(() => {
    if (pendingAttachments.length === 0) return;
    const attachments = consumePendingAttachments();
    if (attachments.length === 0) return;
    setPinnedContexts((prev) => {
      return appendUniquePinnedContexts(prev, attachments);
    });
    // Focus textarea so user can type immediately
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [pendingAttachments, consumePendingAttachments]);

  // Consume an externally-seeded prompt (e.g. "Tailor with AI"): pre-fill the
  // composer and focus it so the user can review and send.
  const pendingComposerInput = useClaudeChatStore(
    (s) => s.pendingComposerInput,
  );
  const consumePendingComposerInput = useClaudeChatStore(
    (s) => s.consumePendingComposerInput,
  );
  useEffect(() => {
    if (pendingComposerInput == null) return;
    const text = consumePendingComposerInput();
    if (text == null) return;
    setInput(text);
    setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.style.height = "auto";
      textarea.style.height = `${textarea.scrollHeight}px`;
      textarea.setSelectionRange(text.length, text.length);
    }, 0);
  }, [pendingComposerInput, consumePendingComposerInput]);

  useEffect(() => {
    if (pendingPinnedContextRemovalLabels.length === 0) return;
    const labels = consumePendingPinnedContextRemovals();
    if (labels.length === 0) return;
    const labelsToRemove = new Set(labels);
    setPinnedContexts((prev) =>
      prev.filter((context) => !labelsToRemove.has(context.label)),
    );
  }, [pendingPinnedContextRemovalLabels, consumePendingPinnedContextRemovals]);

  const currentContextLabel = useMemo(() => {
    if (!selectionRange) return null;
    const file = useDocumentStore
      .getState()
      .files.find((f) => f.id === activeFileId);
    if (!file?.content) return null;
    const start = offsetToLineCol(file.content, selectionRange.start);
    const end = offsetToLineCol(file.content, selectionRange.end);
    return `@${file.relativePath}:${start.line}:${start.col}-${end.line}:${end.col}`;
  }, [selectionRange, activeFileId]);

  // Auto-pin when a new selection is made
  useEffect(() => {
    if (!selectionRange || !currentContextLabel) return;
    const file = useDocumentStore
      .getState()
      .files.find((f) => f.id === activeFileId);
    if (!file?.content) return;
    const nextText = file.content.slice(
      selectionRange.start,
      selectionRange.end,
    );
    // Replace any existing selection-based context (keep file contexts)
    setPinnedContexts((prev) => {
      const existing = prev.find((c) => c.label === currentContextLabel);
      if (existing && existing.selectedText === nextText) {
        return prev;
      }
      const filtered = prev.filter(
        (c) => !c.label.includes(":") || c.label.startsWith("@attachments/"),
      );
      return [
        ...filtered,
        {
          label: currentContextLabel,
          filePath: file.relativePath,
          selectedText: nextText,
        },
      ];
    });
  }, [selectionRange, currentContextLabel, activeFileId]);

  // Compute @ mention matches
  useEffect(() => {
    if (mentionQuery === null) {
      setMentionFiles((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const q = mentionQuery.toLowerCase();
    const matched = files
      .filter(
        (f) =>
          f.relativePath.toLowerCase().includes(q) ||
          f.name.toLowerCase().includes(q),
      )
      .slice(0, 8);
    setMentionFiles(matched);
    setMentionIndex(0);
  }, [mentionQuery, files]);

  // Load slash commands when picker is activated (keep loaded after close for send resolution)
  useEffect(() => {
    if (slashQuery === null) return;
    invoke<SlashCommand[]>("slash_commands_list", {
      projectPath: projectRoot ?? undefined,
    })
      .then(setSlashCommands)
      .catch(() => setSlashCommands([]));
  }, [slashQuery !== null, projectRoot]);

  const buildPinnedContextForFile = useCallback(
    async (file: ProjectFileMeta | ProjectFile): Promise<PinnedContext> => {
      const isTextFile = isTextContent(file.type);
      const storeFile = isTextFile
        ? useDocumentStore.getState().files.find((f) => f.id === file.id)
        : undefined;

      return {
        label: `@${file.relativePath}`,
        filePath: file.relativePath,
        selectedText: isTextFile
          ? (storeFile?.content ??
            ("content" in file ? file.content : undefined) ??
            "")
          : `[Referenced file: ${file.relativePath} (${file.type} file)]`,
      };
    },
    [],
  );

  const selectMention = useCallback(
    async (file: ProjectFileMeta | ProjectFile) => {
      // Replace @query with empty and pin the file as context
      const textarea = textareaRef.current;
      if (!textarea) return;
      const cursorPos = textarea.selectionStart;
      // Find the @ position before cursor
      const textBefore = input.slice(0, cursorPos);
      const atIndex = textBefore.lastIndexOf("@");
      if (atIndex === -1) return;
      const newInput = input.slice(0, atIndex) + input.slice(cursorPos);
      setInput(newInput);
      setMentionQuery(null);

      // Pin the whole file as context
      const context = await buildPinnedContextForFile(file);
      setPinnedContexts((prev) => [...prev, context]);

      // Refocus textarea
      setTimeout(() => textarea.focus(), 0);
    },
    [buildPinnedContextForFile, input],
  );

  const selectSlashCommand = useCallback((command: SlashCommand) => {
    // Insert command syntax into input (opcode-style)
    const newInput = command.accepts_arguments
      ? `${command.full_command} `
      : `${command.full_command} `;

    setInput(newInput);
    setSlashQuery(null);
    slashSelectedRef.current = true;
    setModelPickerOpen(false);

    // Refocus and move cursor to end
    setTimeout(() => {
      const textarea = textareaRef.current;
      if (textarea) {
        textarea.focus();
        textarea.selectionStart = textarea.selectionEnd = newInput.length;
        // Auto-resize
        textarea.style.height = "auto";
        textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
      }
    }, 0);
  }, []);

  const openSlashPicker = useCallback(() => {
    setInput("/");
    setSlashQuery("");
    setMentionQuery(null);
    slashSelectedRef.current = false;
    setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = 1;
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    }, 0);
  }, []);

  const openMentionPicker = useCallback(() => {
    const prefix = input.length > 0 && !input.endsWith(" ") ? " @" : "@";
    const newInput = `${input}${prefix}`;
    setInput(newInput);
    setMentionQuery("");
    setSlashQuery(null);
    setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = newInput.length;
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    }, 0);
  }, [input]);

  const clearComposerInput = useCallback(() => {
    setInput("");
    setMentionQuery(null);
    setSlashQuery(null);
    slashSelectedRef.current = false;
    setGhostText("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.focus();
    }
  }, []);

  // Dismiss any pending/visible ghost text and bump the request id so an
  // in-flight prediction can't apply itself after the user has moved on.
  const dismissGhostText = useCallback(() => {
    ghostRequestIdRef.current++;
    if (ghostDebounceRef.current) {
      clearTimeout(ghostDebounceRef.current);
      ghostDebounceRef.current = null;
    }
    setGhostText("");
  }, []);

  const storedDraftRevision = useClaudeChatStore((s) => {
    const draft = s.tabs.find((t) => t.id === s.activeTabId)?.draft;
    return `${draft?.input ?? ""}\0${draft?.pinnedContexts.length ?? 0}`;
  });

  // When the active tab draft changes externally (header Clear, starter prompts),
  // sync the local composer without waiting for a tab switch.
  useEffect(() => {
    const draft = useClaudeChatStore
      .getState()
      .tabs.find((t) => t.id === activeTabId)?.draft;
    if (!draft) return;

    const storedEmpty =
      !draft.input.trim() && draft.pinnedContexts.length === 0;
    const localHasContent =
      inputRef.current.trim().length > 0 ||
      pinnedContextsRef.current.length > 0;

    if (storedEmpty && localHasContent) {
      setInput("");
      setPinnedContexts([]);
      setMentionQuery(null);
      setSlashQuery(null);
      setPinnedExpanded(false);
      dismissGhostText();
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      return;
    }

    if (
      !storedEmpty &&
      !localHasContent &&
      (draft.input.trim() || (draft.pinnedContexts?.length ?? 0) > 0)
    ) {
      setInput(draft.input);
      setPinnedContexts(draft.pinnedContexts ?? []);
      setMentionQuery(null);
      setSlashQuery(null);
      setPinnedExpanded(false);
      dismissGhostText();
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        textareaRef.current.focus();
      }
    }
  }, [activeTabId, dismissGhostText, storedDraftRevision]);

  // Whether a popup is open — ghost text must stay suppressed while either the
  // slash-command or @-mention picker is showing.
  const popupOpen = slashQuery !== null || mentionQuery !== null;

  // Ghost-text predictive completion — fires after a typing pause when the
  // caret is at the end of the input. Cancellation-safe via requestId; never
  // throws into render (errors degrade silently — this is passive AI).
  useEffect(() => {
    if (ghostDebounceRef.current) {
      clearTimeout(ghostDebounceRef.current);
      ghostDebounceRef.current = null;
    }

    if (!aiChatGhostText || !canUseAiAssist() || popupOpen || isStreaming) {
      setGhostText("");
      return;
    }

    const prefix = input;
    // Skip empty/very short input and anything that looks like a command.
    if (prefix.trim().length < 12 || prefix.startsWith("/")) {
      setGhostText("");
      return;
    }

    const id = ++ghostRequestIdRef.current;
    ghostDebounceRef.current = setTimeout(() => {
      // Only complete when the caret sits at the very end of the input.
      const textarea = textareaRef.current;
      if (
        textarea &&
        (textarea.selectionStart !== prefix.length ||
          textarea.selectionEnd !== prefix.length)
      ) {
        return;
      }
      void fetchPredictiveContinuation(prefix)
        .then((continuation) => {
          if (id !== ghostRequestIdRef.current) return;
          // Guard against the input having changed underneath us.
          if (inputRef.current !== prefix) return;
          setGhostText(continuation.trim() ? continuation : "");
        })
        .catch(() => {
          if (id === ghostRequestIdRef.current) setGhostText("");
        });
    }, 600);

    return () => {
      if (ghostDebounceRef.current) {
        clearTimeout(ghostDebounceRef.current);
        ghostDebounceRef.current = null;
      }
    };
    // aiAssistEnabled / agentBackend / selectedProviderCredentialId are
    // the reactive gating inputs read by canUseAiAssist(); include them so the
    // effect re-evaluates when AI assist is toggled or a provider is selected
    // while text is already in the box.
  }, [
    input,
    aiChatGhostText,
    popupOpen,
    isStreaming,
    aiAssistEnabled,
    agentBackend,
    selectedProviderCredentialId,
  ]);

  // Accept the current ghost text — append it to the input and clear.
  const acceptGhostText = useCallback(() => {
    if (!ghostText) return;
    recordPersonalizationEvent("predictive_accepted");
    setInput((prev) => prev + ghostText);
    setGhostText("");
    setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const end = textarea.value.length;
      textarea.focus();
      textarea.setSelectionRange(end, end);
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    }, 0);
  }, [ghostText]);

  // "Improve my prompt" — user-triggered, so errors surface via toast.
  const handleImprovePrompt = useCallback(async () => {
    if (!aiPromptImprove || !canUseAiAssist()) return;
    const draft = inputRef.current.trim();
    if (!draft || improvingPrompt) return;
    dismissGhostText();
    setImprovingPrompt(true);
    setPromptImproveError(null);
    recordPersonalizationEvent("feature_used", { feature: "prompt_improve" });
    try {
      const improved = await improvePrompt(draft);
      const next = improved.trim();
      if (next) {
        setInput(next);
        setTimeout(() => {
          const textarea = textareaRef.current;
          if (!textarea) return;
          textarea.focus();
          textarea.setSelectionRange(next.length, next.length);
          textarea.style.height = "auto";
          textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
        }, 0);
      }
    } catch (err) {
      log.warn("Improve prompt failed", { error: String(err) });
      setPromptImproveError("Couldn't improve the prompt. Please try again.");
    } finally {
      setImprovingPrompt(false);
    }
  }, [aiPromptImprove, dismissGhostText, improvingPrompt]);

  // Handle file drops — guard against duplicate calls from stale HMR listeners
  const isProcessingDropRef = useRef(false);
  const handleFileDropRef = useRef<(paths: string[]) => Promise<void>>(
    async () => {},
  );
  handleFileDropRef.current = async (paths: string[]) => {
    if (!projectRoot || paths.length === 0) return;
    if (isProcessingDropRef.current) return;
    isProcessingDropRef.current = true;

    try {
      // Import files to attachments/ folder — returns actual (deduplicated) relative paths
      const importedPaths = await importFiles(paths, "attachments");

      // Pin each file as context
      const storeFiles = useDocumentStore.getState().files;
      const newContexts: PinnedContext[] = [];

      for (const relativePath of importedPaths) {
        const imported = storeFiles.find(
          (f) => f.relativePath === relativePath,
        );

        if (imported) {
          newContexts.push(await buildPinnedContextForFile(imported));
        } else {
          // File imported but type might be filtered out — still pin as reference
          newContexts.push({
            label: `@${relativePath}`,
            filePath: relativePath,
            selectedText: `[Attached file: ${relativePath}]`,
          });
        }
      }

      if (newContexts.length > 0) {
        setPinnedContexts((prev) => {
          return appendUniquePinnedContexts(prev, newContexts);
        });
      }
    } finally {
      isProcessingDropRef.current = false;
    }
  };

  const handleAttachFiles = useCallback(async () => {
    if (!projectRoot) return;
    const selected = await open({
      multiple: true,
      directory: false,
      title: "Attach files",
    });
    const paths =
      typeof selected === "string"
        ? [selected]
        : Array.isArray(selected)
          ? selected
          : [];
    if (paths.length === 0) return;
    await handleFileDropRef.current(paths);
  }, [projectRoot]);

  // Listen for Tauri drag-drop events (OS file drops)
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (cancelled) return;
        const { type } = event.payload;
        if (type === "enter") {
          setIsDragOver(true);
        } else if (type === "drop") {
          setIsDragOver(false);
          // Skip if the sidebar already handled this drop (OS file dropped on sidebar file tree)
          if ((window as any).__sidebarHandledDrop) {
            log.debug("skipped — sidebar handled this drop");
            return;
          }
          const paths = (event.payload as { paths: string[] }).paths;
          if (paths?.length > 0) {
            await handleFileDropRef.current?.(paths);
          }
        } else if (type === "leave") {
          setIsDragOver(false);
        }
      })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Not in Tauri environment (dev mode), ignore
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Handle clipboard paste — detect files (screenshots, images) and save to attachments/
  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const clipboardFiles = e.clipboardData?.files;
      if (!clipboardFiles || clipboardFiles.length === 0 || !projectRoot)
        return;

      // Check if there are actual file items (not just text)
      const fileItems = Array.from(clipboardFiles);
      if (fileItems.length === 0) return;

      e.preventDefault();

      const newContexts: PinnedContext[] = [];

      for (const [index, file] of fileItems.entries()) {
        if (file.type.startsWith("image/")) {
          try {
            const fileName = safePastedFileName(file, index);
            const tempRoot = await join(
              await tempDir(),
              "DevPrism",
              "chat-pastes",
            );
            if (!(await exists(tempRoot))) {
              await mkdir(tempRoot, { recursive: true });
            }
            const fullPath = await join(
              tempRoot,
              `${scratchSuffix()}-${index + 1}-${fileName}`,
            );
            const buffer = await file.arrayBuffer();
            await writeFile(fullPath, new Uint8Array(buffer));

            newContexts.push({
              label:
                fileItems.length > 1
                  ? `Pasted image ${index + 1}`
                  : "Pasted image",
              filePath: fullPath,
              selectedText: [
                `[Temporary pasted image: ${fullPath}]`,
                "Use this image file as visual context for the user's message.",
              ].join("\n"),
              imageDataUrl: await readFileAsDataUrl(file),
              isTemporary: true,
            });
          } catch (err) {
            log.error("Failed to save pasted image", {
              fileName: file.name || "clipboard image",
              error: String(err),
            });
          }
          continue;
        }

        // Generate a filename — use the original name or a timestamp-based name for screenshots
        let fileName = file.name;
        if (!fileName || fileName === "image.png") {
          const ext = file.type.split("/")[1] || "png";
          fileName = `paste-${scratchSuffix()}.${ext}`;
        }

        const targetName = `attachments/${fileName}`;

        try {
          // Ensure attachments/ directory exists
          const attachmentsDir = await join(projectRoot, "attachments");
          if (!(await exists(attachmentsDir))) {
            await mkdir(attachmentsDir, { recursive: true });
          }

          // Deduplicate filename
          const uniqueName = await getUniqueTargetName(projectRoot, targetName);
          const fullPath = await join(projectRoot, uniqueName);

          // Read file data and write to disk
          const buffer = await file.arrayBuffer();
          await writeFile(fullPath, new Uint8Array(buffer));

          let content: string;

          if (isPdfPath(uniqueName) || file.type === "application/pdf") {
            content = `[Attached file: ${uniqueName} (PDF)]`;
          } else {
            // Determine if it's a text file
            const isText = file.type.startsWith("text/");
            content = isText
              ? await file.text()
              : `[Attached file: ${uniqueName} (${file.type})]`;
          }

          newContexts.push({
            label: `@${uniqueName}`,
            filePath: uniqueName,
            selectedText: content,
          });
        } catch (err) {
          log.error("Failed to save pasted file", {
            fileName,
            error: String(err),
          });
        }
      }

      if (newContexts.length > 0) {
        if (newContexts.some((context) => context.label.startsWith("@"))) {
          // Refresh only for files imported into the project tree.
          await refreshFiles();
        }

        setPinnedContexts((prev) => {
          return appendUniquePinnedContexts(prev, newContexts);
        });
      }
    },
    [projectRoot, refreshFiles],
  );

  const handleSend = useCallback(() => {
    const trimmed = input.trim();
    if (!trimmed) return;
    if (!providerSelectionReady) return;
    if (imageCompatibilityError) {
      setChatError(activeTabId, imageCompatibilityError);
      return;
    }

    // Resolve slash commands: if input starts with /command, find the command and substitute $ARGUMENTS
    // Skills (scope === "skill") are passed through as-is — Claude handles them via the Skill tool.
    let finalPrompt = trimmed;
    const slashMatch = trimmed.match(/^\/(\S+)\s*([\s\S]*)/);
    if (slashMatch && slashCommands.length > 0) {
      const cmdName = slashMatch[1];
      const args = slashMatch[2].trim();
      const matched = slashCommands.find(
        (cmd) => cmd.full_command === `/${cmdName}` || cmd.name === cmdName,
      );
      if (matched && matched.scope !== "skill") {
        finalPrompt = matched.content;
        if (matched.accepts_arguments && args) {
          finalPrompt = finalPrompt.replace(/\$ARGUMENTS/g, args);
        }
      }
    }

    setInput("");
    setMentionQuery(null);
    setSlashQuery(null);
    slashSelectedRef.current = false;
    setGhostText("");

    let contextOverride: PromptContextOverride | undefined;
    if (pinnedContexts.length > 0) {
      const combinedLabel = pinnedContexts.map((c) => c.label).join(", ");
      const combinedText = pinnedContexts
        .map((c) => c.selectedText)
        .join("\n\n---\n\n");
      contextOverride = {
        label: combinedLabel,
        filePath: pinnedContexts[0].filePath,
        selectedText: combinedText,
        temporaryFilePaths: temporaryFilePaths(pinnedContexts),
      };
    }

    if (isStreaming) {
      queueGuidance(activeTabId, finalPrompt, contextOverride);
    } else if (contextOverride) {
      sendPrompt(finalPrompt, contextOverride);
    } else {
      sendPrompt(finalPrompt);
    }
    // Reset textarea height
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    // Clear pinned contexts after send. Temporary files are removed by the
    // completion event once the provider has finished with them.
    setPinnedContexts([]);
  }, [
    activeTabId,
    input,
    isStreaming,
    queueGuidance,
    sendPrompt,
    pinnedContexts,
    imageCompatibilityError,
    providerSelectionReady,
    setChatError,
    slashCommands,
  ]);

  const handleGuideQueuedGuidance = useCallback(
    (guidance: QueuedGuidance) => {
      if (isStreaming) {
        void forceQueuedGuidanceNow(activeTabId, guidance.id);
        return;
      }

      removeQueuedGuidance(activeTabId, guidance.id);
      void sendPrompt(guidance.prompt, guidance.contextOverride);
    },
    [
      activeTabId,
      forceQueuedGuidanceNow,
      isStreaming,
      removeQueuedGuidance,
      sendPrompt,
    ],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Ghost-text predictive completion — only when no popup is open.
      if (ghostText && slashQuery === null && mentionQuery === null) {
        if (e.key === "Tab" && !e.shiftKey) {
          e.preventDefault();
          acceptGhostText();
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          dismissGhostText();
          return;
        }
        // Any other navigation/whitespace key dismisses the suggestion so it
        // never lingers over stale input; the effect re-fetches as needed.
        if (
          e.key === "ArrowLeft" ||
          e.key === "ArrowRight" ||
          e.key === "ArrowUp" ||
          e.key === "ArrowDown" ||
          e.key === "Home" ||
          e.key === "End"
        ) {
          dismissGhostText();
        }
      }

      if (e.key === "Escape") {
        if (modelPickerOpen) {
          e.preventDefault();
          setModelPickerOpen(false);
          return;
        }
        if (mentionQuery !== null) {
          e.preventDefault();
          setMentionQuery(null);
          return;
        }
        if (hasInput && slashQuery === null) {
          e.preventDefault();
          const clearedDraft = input;
          clearComposerInput();
          toast("Draft cleared", {
            action: {
              label: "Undo",
              onClick: () => setInput(clearedDraft),
            },
          });
          return;
        }
      }

      // Slash command picker is open — let the picker handle keyboard events
      // (it uses window.addEventListener for ArrowUp/Down, Enter, Escape)
      if (slashQuery !== null) {
        if (
          e.key === "Enter" ||
          e.key === "ArrowDown" ||
          e.key === "ArrowUp" ||
          e.key === "Escape"
        ) {
          e.preventDefault();
          return;
        }
      }

      // @ mention navigation
      if (mentionQuery !== null && mentionFiles.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionIndex((i) => Math.min(i + 1, mentionFiles.length - 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionIndex((i) => Math.max(i - 1, 0));
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          void selectMention(mentionFiles[mentionIndex]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setMentionQuery(null);
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
      // Backspace at start of empty input removes last pinned context
      if (e.key === "Backspace" && pinnedContexts.length > 0 && input === "") {
        e.preventDefault();
        setPinnedContexts((prev) => prev.slice(0, -1));
      }
    },
    [
      handleSend,
      pinnedContexts,
      input,
      mentionQuery,
      mentionFiles,
      mentionIndex,
      selectMention,
      slashQuery,
      modelPickerOpen,
      hasInput,
      clearComposerInput,
      ghostText,
      acceptGhostText,
      dismissGhostText,
    ],
  );

  const handleInput = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const value = e.target.value;
      setInput(value);

      // Detect / slash command trigger — only at the very start of input
      const slashMatch = value.match(/^\/(\S*)$/);
      if (slashMatch) {
        // Typing /query with no space yet — open picker
        slashSelectedRef.current = false;
        setSlashQuery(slashMatch[1]);
        setMentionQuery(null);
      } else if (slashSelectedRef.current) {
        // User already selected a command — don't re-open picker
      } else if (!value.startsWith("/")) {
        setSlashQuery(null);
      }

      // Detect @ mention trigger (only when not in slash command mode)
      if (!value.startsWith("/")) {
        const cursorPos = e.target.selectionStart;
        const textBefore = value.slice(0, cursorPos);
        // Match @ at start of input or after a space
        const atMatch = textBefore.match(/(?:^|[\s])@([^\s]*)$/);
        if (atMatch) {
          setMentionQuery(atMatch[1]);
        } else {
          setMentionQuery(null);
        }
      }

      // Auto-resize
      const el = e.target;
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    },
    [],
  );

  // Scroll active mention into view
  useEffect(() => {
    if (mentionRef.current) {
      const active = mentionRef.current.querySelector("[data-active=true]");
      active?.scrollIntoView({ block: "nearest" });
    }
  }, [mentionIndex]);

  // Close model picker on click outside or Escape (Escape restores focus to the
  // trigger for keyboard/AT users).
  useEffect(() => {
    if (!modelPickerOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        modelPickerRef.current &&
        !modelPickerRef.current.contains(target) &&
        modelButtonRef.current &&
        !modelButtonRef.current.contains(target)
      ) {
        setModelPickerOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setModelPickerOpen(false);
        modelButtonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [modelPickerOpen]);

  const claudeModelOptions = [
    {
      id: "sonnet" as const,
      name: "Sonnet",
      desc: "Fast, efficient for most tasks",
      icon: <ZapIcon className="size-3.5" />,
    },
    {
      id: "opus" as const,
      name: "Opus",
      desc: "Most capable, complex reasoning",
      icon: <SparklesIcon className="size-3.5" />,
    },
    {
      id: "haiku" as const,
      name: "Haiku",
      desc: "Fastest, simple tasks",
      icon: <RabbitIcon className="size-3.5" />,
    },
    {
      id: "opusplan" as const,
      name: "Opus Plan",
      desc: "Opus plans the turn. Sonnet writes.",
      icon: <SparklesIcon className="size-3.5" />,
    },
  ];
  const activeProviderModelOptions = selectedProviderCredential
    ? Array.from(
        new Set(
          (
            providerModelOptions[selectedProviderCredential.id] ?? [
              selectedProviderCredential.model,
            ]
          )
            .map(modelInfoId)
            .filter(Boolean),
        ),
      ).filter((model) =>
        isChatModelOption({
          label: selectedProviderCredential.label,
          baseUrl: selectedProviderCredential.base_url,
          model,
        }),
      )
    : [];
  const activeProviderModelsLoading =
    !!selectedProviderCredential &&
    providerModelLoadingId === selectedProviderCredential.id;
  const activeProviderModelOptionsKey = activeProviderModelOptions.join("\0");
  const collapsedPinnedContexts = pinnedExpanded
    ? pinnedContexts
    : pinnedContexts.slice(0, PINNED_CONTEXT_COLLAPSE_LIMIT);
  const hiddenPinnedCount =
    pinnedContexts.length - collapsedPinnedContexts.length;
  const showComposerHints =
    composerFocused && !hasInput && !isStreaming && !isDragOver;

  useLayoutEffect(() => {
    if (
      !modelPickerOpen ||
      claudeProviderActive ||
      activeProviderModelsLoading
    ) {
      return;
    }

    const list = providerModelListRef.current;
    const item = providerModelItemRefs.current[directProviderModel];
    if (!list || !item) return;

    const itemTop = item.offsetTop - list.offsetTop;
    const centeredTop =
      itemTop - Math.max(0, (list.clientHeight - item.offsetHeight) / 2);
    list.scrollTop = Math.max(0, centeredTop);
  }, [
    activeProviderModelOptionsKey,
    activeProviderModelsLoading,
    claudeProviderActive,
    directProviderModel,
    modelPickerOpen,
    selectedProviderCredential?.id,
  ]);

  return (
    <div
      ref={composerRef}
      className="relative mx-auto w-full max-w-[44rem] shrink-0 px-4 pb-4"
      style={
        {
          "--composer-bg":
            "color-mix(in oklab, var(--color-muted) 28%, var(--color-background))",
          "--composer-radius": "1.25rem",
          "--composer-padding": "6px",
        } as CSSProperties
      }
    >
      {/* / slash command picker — portal to body to escape all stacking contexts */}
      {slashQuery !== null && (
        <SlashCommandPicker
          projectPath={projectRoot}
          query={slashQuery}
          anchorRef={composerRef}
          onSelect={selectSlashCommand}
          onActiveOptionChange={setActiveSlashOptionId}
          onClose={() => {
            setSlashQuery(null);
            setActiveSlashOptionId(null);
            textareaRef.current?.focus();
          }}
        />
      )}

      {/* Model picker popup — portal to body to escape all stacking contexts */}
      {modelPickerOpen &&
        createPortal(
          <div
            ref={modelPickerRef}
            role="menu"
            aria-label="Select provider and model"
            tabIndex={-1}
            onKeyDown={(e) => {
              if (
                e.key !== "ArrowDown" &&
                e.key !== "ArrowUp" &&
                e.key !== "Home" &&
                e.key !== "End"
              ) {
                return;
              }
              const items = Array.from(
                modelPickerRef.current?.querySelectorAll<HTMLButtonElement>(
                  "button:not([disabled])",
                ) ?? [],
              );
              if (items.length === 0) return;
              e.preventDefault();
              const current = items.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              let next: number;
              if (e.key === "Home") next = 0;
              else if (e.key === "End") next = items.length - 1;
              else if (e.key === "ArrowDown")
                next = current < 0 ? 0 : (current + 1) % items.length;
              else next = current <= 0 ? items.length - 1 : current - 1;
              items[next]?.focus();
            }}
            className="fixed w-[30rem] max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl border border-border bg-popover/95 p-1.5 text-popover-foreground shadow-lg backdrop-blur-sm focus:outline-none [&_button:focus-visible]:relative [&_button:focus-visible]:z-10 [&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-ring [&_button:focus-visible]:ring-inset"
            style={{
              left: pickerPos.left,
              bottom: pickerPos.bottom,
              zIndex: 9999,
            }}
          >
            <div className="max-h-[min(28rem,70vh)] overflow-y-auto">
              <div className="px-2 py-1 font-medium text-muted-foreground text-xs">
                Agent
              </div>
              <div className="space-y-0.5 pb-1.5">
                {AGENT_BACKENDS.map((backend) => {
                  const status = backendAvailability[backend.id];
                  const active = agentBackend === backend.id;
                  const iconSrc = getBackendIconSrc(backend.id);
                  const rowDisabled = isStreaming || status === "checking";
                  return (
                    <div
                      key={backend.id}
                      className={cn(
                        "flex items-center gap-1 rounded-lg pr-1 transition-colors",
                        active
                          ? "bg-accent text-accent-foreground"
                          : status === "needs-setup"
                            ? "opacity-60"
                            : "hover:bg-muted",
                        rowDisabled && "pointer-events-none opacity-50",
                      )}
                      title={
                        isStreaming
                          ? "Finish or stop the current response first"
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        disabled={rowDisabled}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-2 pl-3 text-left text-sm"
                        onClick={() => {
                          if (status === "ready") {
                            selectAgentBackend(backend.id, status);
                          }
                        }}
                      >
                        {iconSrc ? (
                          <img
                            src={iconSrc}
                            alt=""
                            className="size-4 shrink-0 object-contain"
                          />
                        ) : (
                          <SparklesIcon className="size-3.5 shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-xs">
                            {backend.label}
                          </div>
                          <div className="truncate text-muted-foreground text-xs">
                            {backend.description}
                          </div>
                        </div>
                        {active && status === "ready" && (
                          <CheckIcon className="size-3 shrink-0" />
                        )}
                      </button>
                      {status === "needs-setup" && !isStreaming && (
                        <button
                          type="button"
                          className="shrink-0 rounded-md px-2 py-1 font-medium text-[10px] text-foreground transition-colors hover:bg-muted"
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            openBackendSetup(backend.id);
                          }}
                        >
                          Set up
                        </button>
                      )}
                      {status === "checking" && (
                        <Loader2Icon className="mr-2 size-3.5 shrink-0 animate-spin text-muted-foreground" />
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="mx-1 border-border border-t" />

              <div
                className={cn(
                  "grid pt-1.5",
                  isNativeOllama || isCursorCli
                    ? "grid-cols-1"
                    : "grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]",
                )}
              >
                {!isNativeOllama && !isCursorCli && (
                  <div className="max-h-80 overflow-y-auto border-border border-r pr-1">
                    <div className="px-2 py-1 font-medium text-muted-foreground text-xs">
                      Provider
                    </div>
                    {showClaudeProvider && (
                      <button
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                          claudeProviderActive
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-muted",
                        )}
                        onClick={() => {
                          setSelectedProviderCredentialId(
                            CLAUDE_CODE_PROVIDER_ID,
                          );
                          setModelPickerOpen(false);
                        }}
                      >
                        {claudeCodeIconSrc ? (
                          <img
                            src={claudeCodeIconSrc}
                            alt=""
                            className="size-4 shrink-0 object-contain"
                          />
                        ) : (
                          <SparklesIcon className="size-3.5 shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-xs">
                            Claude Code
                          </div>
                          <div className="truncate text-muted-foreground text-xs">
                            {claudeModelDisplayName(selectedModel)}
                          </div>
                        </div>
                        {claudeProviderActive && (
                          <CheckIcon className="size-3 shrink-0" />
                        )}
                      </button>
                    )}

                    {openAiCredentials.map((credential) => {
                      const active =
                        selectedProviderCredential?.id === credential.id;
                      const displayName = getProviderDisplayName({
                        label: credential.label,
                        baseUrl: credential.base_url,
                        model: credential.model,
                      });
                      const iconSrc = getProviderIconSrc({
                        label: credential.label,
                        baseUrl: credential.base_url,
                        model: credential.model,
                      });
                      const currentModel =
                        selectedProviderModels[credential.id] ||
                        credential.model;

                      const isDeleting = deletingProviderId === credential.id;
                      const selectCredential = () => {
                        if (isDeleting) return;
                        setSelectedProviderCredentialId(credential.id);
                        setModelPickerOpen(false);
                      };

                      return (
                        <div
                          key={credential.id}
                          className={cn(
                            "group/provider flex items-center gap-1 rounded-lg pr-1 transition-colors",
                            active
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-muted",
                            isDeleting && "pointer-events-none opacity-70",
                          )}
                        >
                          <button
                            type="button"
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-2 pl-3 text-left text-sm"
                            onClick={selectCredential}
                          >
                            {iconSrc ? (
                              <img
                                src={iconSrc}
                                alt=""
                                className="size-4 shrink-0 object-contain"
                              />
                            ) : (
                              <SparklesIcon className="size-3.5 shrink-0" />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-xs">
                                {displayName}
                              </div>
                              <div className="truncate text-muted-foreground text-xs">
                                {currentModel}
                              </div>
                            </div>
                            {active && (
                              <CheckIcon className="size-3 shrink-0" />
                            )}
                          </button>
                          <button
                            type="button"
                            className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label={`Delete ${displayName}`}
                            title="Delete provider"
                            disabled={!!deletingProviderId}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              setProviderDeleteError(null);
                              setProviderDeleteTarget(credential);
                            }}
                          >
                            {isDeleting ? (
                              <Loader2Icon className="size-3.5 animate-spin" />
                            ) : (
                              <Trash2Icon className="size-3.5" />
                            )}
                          </button>
                        </div>
                      );
                    })}
                    <button
                      className="mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-muted-foreground text-sm transition-colors hover:bg-muted hover:text-foreground"
                      onClick={() => {
                        setModelPickerOpen(false);
                        setProviderSetupOpen(true);
                      }}
                    >
                      <PlusIcon className="size-3.5 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-xs">
                          Add Provider
                        </div>
                        <div className="truncate text-xs">
                          Save another API key
                        </div>
                      </div>
                    </button>
                  </div>
                )}

                {isNativeOllama && (
                  <div className="border-border border-b px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      {ollamaIconSrc ? (
                        <img
                          src={ollamaIconSrc}
                          alt=""
                          className="size-5 shrink-0 object-contain"
                        />
                      ) : (
                        <SparklesIcon className="size-5 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-sm">
                          {ollamaDisplayName}
                        </div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {ollamaBaseUrl}
                          {ollamaStatus?.version
                            ? ` · v${ollamaStatus.version}`
                            : ""}
                        </div>
                        {ollamaStatus?.connected && (
                          <div className="mt-0.5 text-[10px] text-muted-foreground">
                            {ollamaStatus.chatModels} chat
                            {ollamaStatus.embeddingModels > 0
                              ? ` · ${ollamaStatus.embeddingModels} embed`
                              : ""}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        title="Refresh Ollama models"
                        aria-label="Refresh Ollama models"
                        disabled={ollamaModelsLoading || ollamaStatusLoading}
                        onClick={(event) => {
                          event.stopPropagation();
                          refreshOllamaModels();
                        }}
                      >
                        <RefreshCwIcon
                          className={cn(
                            "size-3.5",
                            (ollamaModelsLoading || ollamaStatusLoading) &&
                              "animate-spin",
                          )}
                        />
                      </button>
                      <span
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          ollamaModelsError || ollamaStatusError
                            ? "bg-destructive"
                            : ollamaModelsLoading || ollamaStatusLoading
                              ? "animate-pulse bg-muted-foreground"
                              : "bg-success",
                        )}
                        title={
                          ollamaModelsError || ollamaStatusError
                            ? "Ollama unreachable"
                            : ollamaModelsLoading || ollamaStatusLoading
                              ? "Checking Ollama…"
                              : "Ollama connected"
                        }
                      />
                    </div>
                    <p className="mt-2 text-muted-foreground text-xs leading-relaxed">
                      Native offline agent with project file tools. Cloud
                      providers are paused while this mode is on.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
                      <span>Context {nativeNumCtx.toLocaleString()}</span>
                      <span>Temp {nativeTemperature}</span>
                    </div>
                    <button
                      type="button"
                      className="mt-2 text-foreground text-xs underline underline-offset-2 hover:text-primary"
                      onClick={() => {
                        setModelPickerOpen(false);
                        setProviderSetupOpen(true);
                      }}
                    >
                      Ollama &amp; sampling settings
                    </button>
                  </div>
                )}

                {isCursorCli && (
                  <div className="border-border border-b px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      {cursorIconSrc ? (
                        <img
                          src={cursorIconSrc}
                          alt=""
                          className="size-5 shrink-0 object-contain"
                        />
                      ) : (
                        <SparklesIcon className="size-5 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-sm">
                          Cursor CLI
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground">
                          Agent Client Protocol · stream-json fallback
                        </div>
                      </div>
                    </div>
                    <p className="mt-2 text-muted-foreground text-xs leading-relaxed">
                      Cursor manages models and auth in the CLI. There is no
                      in-app model list for this backend.
                    </p>
                  </div>
                )}

                {!isCursorCli && (
                  <div className="flex max-h-80 min-w-0 flex-col pl-1">
                    <div
                      ref={providerModelListRef}
                      className="min-h-0 flex-1 overflow-y-auto"
                    >
                      <div className="px-2 py-1 font-medium text-muted-foreground text-xs">
                        Model
                      </div>
                      {isNativeOllama ? (
                        <>
                          {ollamaModelsLoading && (
                            <div className="space-y-2 px-3 py-2">
                              <Skeleton className="h-7 w-full" />
                              <Skeleton className="h-7 w-4/5" />
                              <Skeleton className="h-7 w-3/5" />
                            </div>
                          )}
                          {ollamaModelsError && (
                            <div className="px-3 py-2 text-destructive-text text-xs leading-relaxed">
                              {ollamaModelsError}
                            </div>
                          )}
                          {(ollamaModelsError ||
                            ollamaStatusError ||
                            (ollamaStatus &&
                              (!ollamaStatus.connected ||
                                ollamaStatus.chatModels === 0))) && (
                            <div className="px-2 pb-2">
                              <OllamaSetupHints
                                compact
                                baseUrl={ollamaBaseUrl}
                                onModelsChanged={() => {
                                  void refreshOllamaModels();
                                }}
                                connected={
                                  Boolean(ollamaStatus?.connected) &&
                                  !ollamaStatusError
                                }
                                chatModels={ollamaStatus?.chatModels ?? 0}
                              />
                            </div>
                          )}
                          {!ollamaModelsLoading && !ollamaModelsError && (
                            <>
                              <button
                                type="button"
                                className={cn(
                                  "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                                  !effectiveOllamaModel
                                    ? "bg-accent text-accent-foreground"
                                    : "hover:bg-muted",
                                )}
                                onClick={() => {
                                  setNativeOllamaModel(null);
                                  setModelPickerOpen(false);
                                }}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium text-xs">
                                    Auto
                                  </div>
                                  <div className="truncate text-muted-foreground text-xs">
                                    First installed chat model
                                  </div>
                                </div>
                                {!effectiveOllamaModel && (
                                  <CheckIcon className="size-3 shrink-0" />
                                )}
                              </button>
                              {[...ollamaModels]
                                .sort(
                                  (a, b) =>
                                    Number(b.chatCapable) -
                                    Number(a.chatCapable),
                                )
                                .map((model) => {
                                  const caps = resolveOllamaCapabilities(
                                    model.name,
                                    ollamaCapabilitiesByModel[model.name],
                                  );
                                  const sizeLabel = formatOllamaModelSize(
                                    model.sizeBytes,
                                  );
                                  return (
                                    <button
                                      key={model.name}
                                      type="button"
                                      disabled={!model.chatCapable}
                                      className={cn(
                                        "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                                        effectiveOllamaModel === model.name
                                          ? "bg-accent text-accent-foreground"
                                          : model.chatCapable
                                            ? "hover:bg-muted"
                                            : "cursor-not-allowed opacity-50",
                                      )}
                                      onClick={() => {
                                        if (!model.chatCapable) return;
                                        setNativeOllamaModel(model.name);
                                        setModelPickerOpen(false);
                                      }}
                                    >
                                      <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-1.5">
                                          <span className="truncate font-medium text-xs">
                                            {model.name}
                                          </span>
                                          {model.chatCapable && (
                                            <OllamaModelBadges
                                              tools={caps.tools}
                                              vision={caps.vision}
                                              source={caps.source}
                                              chatOnly={!caps.tools}
                                            />
                                          )}
                                        </div>
                                        {sizeLabel && (
                                          <div className="text-[10px] text-muted-foreground">
                                            {sizeLabel}
                                          </div>
                                        )}
                                      </div>
                                      {!model.chatCapable && (
                                        <span className="shrink-0 text-[10px] text-muted-foreground">
                                          embed only
                                        </span>
                                      )}
                                      {effectiveOllamaModel === model.name && (
                                        <CheckIcon className="size-3 shrink-0" />
                                      )}
                                    </button>
                                  );
                                })}
                            </>
                          )}
                        </>
                      ) : claudeProviderActive ? (
                        claudeModelOptions.map((m) => (
                          <button
                            key={m.id}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                              selectedModel === m.id
                                ? "bg-accent text-accent-foreground"
                                : "hover:bg-muted",
                            )}
                            onClick={() => {
                              setSelectedModel(m.id);
                              setModelPickerOpen(false);
                            }}
                          >
                            {m.icon}
                            <div className="min-w-0 flex-1">
                              <div className="font-medium text-xs">
                                {m.name}
                              </div>
                              <div className="truncate text-muted-foreground text-xs">
                                {m.desc}
                              </div>
                            </div>
                            {selectedModel === m.id && (
                              <CheckIcon className="size-3 shrink-0" />
                            )}
                          </button>
                        ))
                      ) : selectedProviderCredential ? (
                        <>
                          {activeProviderModelsLoading && (
                            <div className="px-3 py-1.5 text-muted-foreground text-xs">
                              Fetching models...
                            </div>
                          )}
                          {activeProviderModelOptions.map((modelId) => (
                            <button
                              key={modelId}
                              ref={(node) => {
                                if (node) {
                                  providerModelItemRefs.current[modelId] = node;
                                } else {
                                  delete providerModelItemRefs.current[modelId];
                                }
                              }}
                              className={cn(
                                "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                                directProviderModel === modelId
                                  ? "bg-accent text-accent-foreground"
                                  : "hover:bg-muted",
                              )}
                              onClick={() => {
                                setSelectedProviderModel(
                                  selectedProviderCredential.id,
                                  modelId,
                                );
                                setModelPickerOpen(false);
                              }}
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-2">
                                <span className="min-w-0 truncate font-medium text-xs">
                                  {modelId}
                                </span>
                                <ModelCapabilityBadges
                                  label={selectedProviderCredential.label}
                                  baseUrl={selectedProviderCredential.base_url}
                                  model={modelId}
                                />
                              </span>
                              {directProviderModel === modelId && (
                                <CheckIcon className="size-3 shrink-0" />
                              )}
                            </button>
                          ))}
                          {providerModelError && (
                            <div className="px-3 py-1 text-warning-text text-xs">
                              {providerModelError}
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="px-3 py-2 text-muted-foreground text-xs">
                          Select a provider
                        </div>
                      )}
                    </div>
                    {(claudeProviderActive ||
                      (selectedProviderCredential &&
                        !backendUsesNativeRuntime(agentBackend))) && (
                      <div className="shrink-0">
                        <EffortControls
                          effortLevel={effortLevel}
                          setEffortLevel={setEffortLevel}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}

      <Dialog open={providerSetupOpen} onOpenChange={setProviderSetupOpen}>
        <DialogContent className="max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden sm:max-w-none">
          <DialogHeader>
            <DialogTitle>Add AI Provider</DialogTitle>
            <DialogDescription>
              Configure Anthropic or another model provider for this project.
            </DialogDescription>
          </DialogHeader>
          <ClaudeSetup
            variant="provider-dialog"
            onCancel={() => setProviderSetupOpen(false)}
            onSaved={() => {
              setProviderSetupOpen(false);
              const setupState = useClaudeSetupStore.getState();
              const lastCredential =
                setupState.openAiCredentials[
                  setupState.openAiCredentials.length - 1
                ];
              setSelectedProviderCredentialId(
                setupState.activeOpenAiCredentialId ??
                  lastCredential?.id ??
                  CLAUDE_CODE_PROVIDER_ID,
              );
              setProviderModelOptions({});
              setProviderModelError(null);
            }}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={cursorSetupOpen} onOpenChange={setCursorSetupOpen}>
        <DialogContent className="max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden sm:max-w-none">
          <DialogHeader>
            <DialogTitle>Set up Cursor CLI</DialogTitle>
            <DialogDescription>
              Install and authenticate the Cursor agent CLI for this project.
            </DialogDescription>
          </DialogHeader>
          <CursorSetup variant="embedded" />
        </DialogContent>
      </Dialog>

      <Dialog open={groqSetupOpen} onOpenChange={setGroqSetupOpen}>
        <DialogContent className="max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden sm:max-w-none">
          <DialogHeader>
            <DialogTitle>Set up Groq</DialogTitle>
            <DialogDescription>
              Configure a Groq API key for the native Groq backend.
            </DialogDescription>
          </DialogHeader>
          <GroqSetup variant="embedded" />
        </DialogContent>
      </Dialog>

      <Dialog open={ollamaSetupOpen} onOpenChange={setOllamaSetupOpen}>
        <DialogContent className="max-h-[85vh] w-[min(36rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden sm:max-w-none">
          <DialogHeader>
            <DialogTitle>Set up Ollama</DialogTitle>
            <DialogDescription>
              Connect a local Ollama server and pull a chat model.
            </DialogDescription>
          </DialogHeader>
          <OllamaSetupHints
            baseUrl={ollamaBaseUrl}
            onModelsChanged={() => {
              void refreshOllamaStatus();
              void refreshOllamaModels();
            }}
            connected={Boolean(ollamaStatus?.connected) && !ollamaStatusError}
            chatModels={ollamaStatus?.chatModels ?? 0}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!providerDeleteTarget}
        onOpenChange={(open) => {
          if (!open && !deletingProviderId) {
            setProviderDeleteTarget(null);
            setProviderDeleteError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete Provider</DialogTitle>
            <DialogDescription>
              Delete{" "}
              <span className="font-medium text-foreground">
                {providerDeleteTarget
                  ? getProviderDisplayName({
                      label: providerDeleteTarget.label,
                      baseUrl: providerDeleteTarget.base_url,
                      model: providerDeleteTarget.model,
                    })
                  : "this provider"}
              </span>{" "}
              with model{" "}
              <span className="font-mono text-foreground">
                {providerDeleteTarget?.model || "unknown"}
              </span>
              ? The API key will be removed from DevPrism.
            </DialogDescription>
          </DialogHeader>
          {providerDeleteError && (
            <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive-text text-xs">
              {providerDeleteError}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                if (deletingProviderId) return;
                setProviderDeleteTarget(null);
                setProviderDeleteError(null);
              }}
              disabled={!!deletingProviderId}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (providerDeleteTarget) {
                  void handleDeleteProviderCredential(providerDeleteTarget.id);
                }
              }}
              disabled={!providerDeleteTarget || !!deletingProviderId}
            >
              {deletingProviderId ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <Trash2Icon className="size-3.5" />
              )}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* @ mention dropdown */}
      {slashQuery === null && mentionQuery !== null && (
        <div
          ref={mentionRef}
          className="absolute right-4 bottom-full left-4 mb-2 max-h-52 overflow-y-auto rounded-xl border border-border/80 bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-sm"
        >
          <div className="px-2.5 py-1.5 font-medium text-[10px] text-muted-foreground uppercase tracking-wide">
            Mention file
          </div>
          {mentionFiles.length === 0 ? (
            <div className="px-2.5 py-3 text-muted-foreground text-xs">
              No files match{" "}
              <span className="font-mono text-foreground/80">
                @{mentionQuery}
              </span>
            </div>
          ) : (
            mentionFiles.map((file, i) => {
              const parts = file.relativePath.split("/");
              const fileName = parts.pop()!;
              const dirPath = parts.length > 0 ? `${parts.join("/")}/` : "";
              return (
                <button
                  key={file.id}
                  data-active={i === mentionIndex}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors",
                    i === mentionIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-muted/70",
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault(); // prevent textarea blur
                    void selectMention(file);
                  }}
                  onMouseEnter={() => setMentionIndex(i)}
                >
                  {getFileIcon(file)}
                  <span className="truncate font-mono text-sm">{fileName}</span>
                  {dirPath && (
                    <span className="ml-auto shrink-0 font-mono text-muted-foreground text-xs">
                      {dirPath}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}

      <div
        className={cn(
          "flex w-full flex-col overflow-hidden rounded-(--composer-radius) border bg-(--composer-bg) p-(--composer-padding) shadow-(--composer-shadow) transition-[border-color,box-shadow,ring-color] focus-within:border-border focus-within:shadow-(--composer-shadow-focus) focus-within:ring-1 focus-within:ring-border/40 dark:border-muted-foreground/15 dark:focus-within:border-muted-foreground/30 dark:focus-within:ring-muted-foreground/20",
          isDragOver
            ? "border-primary/50 border-dashed bg-[color-mix(in_oklab,var(--color-primary)_8%,var(--color-background))] ring-1 ring-primary/20"
            : "border-border/60",
          isStreaming &&
            !isDragOver &&
            "border-primary/25 dark:border-primary/20",
        )}
        aria-busy={isStreaming}
      >
        {visibleQueuedGuidance.length > 0 && (
          <div className="mx-1 mb-1 max-h-24 overflow-y-auto rounded-lg border border-border/50 bg-background/70 text-xs">
            <div className="sticky top-0 border-border/40 border-b bg-background/90 px-2.5 py-1 font-medium text-[10px] text-muted-foreground uppercase tracking-wide">
              Queued · {visibleQueuedGuidance.length}
            </div>
            {visibleQueuedGuidance.map((guidance) => {
              const displayText = formatGuidanceText(guidance);
              return (
                <div
                  key={guidance.id}
                  className="flex min-h-8 items-center gap-1.5 border-border/40 border-b px-2.5 py-1.5 last:border-b-0"
                >
                  <ListEndIcon className="size-3 shrink-0 text-primary/60" />
                  <span className="min-w-0 flex-1 truncate text-foreground/80">
                    {displayText}
                  </span>
                  <button
                    type="button"
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 font-medium text-muted-foreground text-xs transition-colors hover:bg-muted hover:text-foreground"
                    title={
                      isStreaming ? "Guide this item now" : "Send this guidance"
                    }
                    onClick={() => handleGuideQueuedGuidance(guidance)}
                  >
                    <CornerDownRightIcon className="size-3" />
                    Guide
                  </button>
                  <button
                    type="button"
                    aria-label="Remove queued guidance"
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-text"
                    onClick={() => {
                      void cleanupTemporaryFilePaths(
                        guidance.contextOverride?.temporaryFilePaths,
                      );
                      removeQueuedGuidance(activeTabId, guidance.id);
                    }}
                  >
                    <Trash2Icon className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Pinned context chips */}
        {pinnedContexts.length > 0 && (
          <div className="mx-1 mb-1 flex flex-wrap items-center gap-1.5">
            {collapsedPinnedContexts.map((ctx, i) =>
              ctx.imageDataUrl ? (
                <div
                  key={`${ctx.label}-${i}`}
                  className="group relative overflow-hidden rounded-lg border border-border/70 bg-muted/50 shadow-sm"
                >
                  <img
                    src={ctx.imageDataUrl}
                    alt={ctx.label}
                    className="block h-14 w-auto max-w-[8rem] object-contain"
                  />
                  <button
                    aria-label="Remove attachment"
                    onClick={() => {
                      void cleanupTemporaryPinnedContext(ctx);
                      setPinnedContexts((prev) =>
                        prev.filter((item) => item !== ctx),
                      );
                    }}
                    className="absolute top-0.5 right-0.5 rounded-full bg-background/90 p-0.5 opacity-0 shadow-sm transition-opacity group-hover:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              ) : (
                <span
                  key={`${ctx.label}-${i}`}
                  title={ctx.label}
                  className="inline-flex max-w-[14rem] items-center gap-1 rounded-full border border-border/60 bg-muted/50 py-0.5 pr-1 pl-2 text-foreground/80 text-xs"
                >
                  <FileTextIcon className="size-3 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium">
                    {formatPinnedLabel(ctx.label)}
                  </span>
                  <button
                    aria-label="Remove context"
                    onClick={() => {
                      void cleanupTemporaryPinnedContext(ctx);
                      setPinnedContexts((prev) =>
                        prev.filter((item) => item !== ctx),
                      );
                    }}
                    className="ml-0.5 rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-muted-foreground/15 hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                </span>
              ),
            )}
            {hiddenPinnedCount > 0 && (
              <button
                type="button"
                aria-label={`Show ${hiddenPinnedCount} more attached files`}
                aria-expanded={pinnedExpanded}
                onClick={() => setPinnedExpanded(true)}
                className="rounded-full border border-border/60 bg-background/80 px-2 py-0.5 text-muted-foreground text-xs transition-colors hover:bg-muted hover:text-foreground"
              >
                +{hiddenPinnedCount} more
              </button>
            )}
            {pinnedExpanded &&
              pinnedContexts.length > PINNED_CONTEXT_COLLAPSE_LIMIT && (
                <button
                  type="button"
                  aria-expanded={pinnedExpanded}
                  onClick={() => setPinnedExpanded(false)}
                  className="rounded-full border border-border/60 bg-background/80 px-2 py-0.5 text-muted-foreground text-xs transition-colors hover:bg-muted hover:text-foreground"
                >
                  Show less
                </button>
              )}
            {pinnedContexts.length > 1 && (
              <button
                type="button"
                aria-label="Remove all attached context"
                onClick={() => {
                  for (const ctx of pinnedContexts) {
                    cleanupTemporaryPinnedContext(ctx);
                  }
                  setPinnedContexts([]);
                  setPinnedExpanded(false);
                }}
                className="rounded-full px-2 py-0.5 text-muted-foreground text-xs transition-colors hover:bg-muted hover:text-foreground"
              >
                Clear all
              </button>
            )}
          </div>
        )}

        {imageCompatibilityError && (
          <div className="mx-1 mb-1 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-destructive-text text-xs leading-relaxed">
            {imageCompatibilityError}
          </div>
        )}
        {isNativeOllama && (ollamaStatusError || ollamaModelsError) && (
          <div className="mx-1 mb-1 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-destructive-text text-xs leading-relaxed">
            <span className="min-w-0 flex-1">
              {ollamaStatusError || ollamaModelsError}
            </span>
            <button
              type="button"
              aria-label="Retry loading Ollama models"
              className="inline-flex shrink-0 items-center gap-1 underline underline-offset-2 hover:opacity-80"
              onClick={() => refreshOllamaModels()}
            >
              <RefreshCwIcon className="size-3" aria-hidden />
              Retry
            </button>
          </div>
        )}
        {ollamaToolsWarning && (
          <div
            className={cn(
              "mx-1 mb-1 rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed",
              chatOnlyMode
                ? "border-info/30 bg-info/8 text-info"
                : "border-warning/30 bg-warning/8 text-warning-text",
            )}
          >
            {chatOnlyMode && (
              <span className="mr-1.5 rounded bg-info/15 px-1.5 py-px font-medium text-[10px] uppercase tracking-wide">
                Chat-only
              </span>
            )}
            {ollamaToolsWarning}
          </div>
        )}

        <ChatSpaceSuggestions
          visible={!isStreaming && !input.trim() && !isDragOver}
        />
        <ChatFollowUpSuggestions
          visible={!isStreaming && !input.trim() && !isDragOver}
        />

        {promptImproveError && (
          <p className="mx-2 mb-1 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-destructive-text text-xs">
            {promptImproveError}
          </p>
        )}

        {isDragOver ? (
          <div className="flex min-h-[3.25rem] items-center justify-center gap-2 px-3 py-2 text-muted-foreground text-sm">
            <PaperclipIcon className="size-4 text-primary" />
            <span>Drop files to attach</span>
          </div>
        ) : (
          <div className="flex items-end gap-1 px-1">
            <div className="relative min-h-[2.75rem] flex-1">
              {/* Ghost-text overlay — mirrors the textarea metrics so the
                  predicted continuation renders inline after the caret. */}
              {ghostText && (
                <div
                  ref={ghostMirrorRef}
                  aria-hidden
                  className="pointer-events-none absolute inset-0 max-h-36 overflow-hidden whitespace-pre-wrap break-words px-2 py-2 text-[0.9375rem] leading-relaxed"
                >
                  <span className="invisible">{input}</span>
                  <span className="text-muted-foreground">{ghostText}</span>
                </div>
              )}
              <textarea
                ref={textareaRef}
                value={input}
                onChange={handleInput}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onFocus={() => setComposerFocused(true)}
                onBlur={() => setComposerFocused(false)}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={slashQuery !== null}
                aria-controls="slash-command-listbox"
                aria-activedescendant={
                  slashQuery !== null
                    ? (activeSlashOptionId ?? undefined)
                    : undefined
                }
                aria-label={
                  isStreaming
                    ? "Add guidance for the next turn"
                    : "Message DevPrism"
                }
                placeholder={
                  isStreaming
                    ? "Add guidance for the next turn…"
                    : pinnedContexts.length > 0
                      ? "Add a message about the attached context…"
                      : "Message DevPrism…"
                }
                className="relative max-h-36 min-h-[2.75rem] w-full resize-none bg-transparent px-2 py-2 text-[0.9375rem] leading-relaxed outline-none placeholder:text-muted-foreground"
                rows={1}
              />
            </div>
            <div className="flex shrink-0 flex-col items-center gap-1 pb-1.5">
              {hasInput && (
                <button
                  type="button"
                  aria-label="Clear message"
                  title="Clear (Esc)"
                  onClick={clearComposerInput}
                  className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              )}
              <TooltipIconButton
                tooltip={
                  isStreaming && !hasInput
                    ? "Stop generation"
                    : isStreaming
                      ? "Queue guidance (Enter)"
                      : hasInput
                        ? "Send (Enter)"
                        : "Type a message to send"
                }
                side="top"
                variant={isStreaming && !hasInput ? "outline" : "default"}
                size="icon"
                className={cn(
                  "size-9 shrink-0 rounded-full transition-all",
                  isStreaming && !hasInput
                    ? "border-destructive/40 text-destructive-text hover:bg-destructive/10 hover:text-destructive-text"
                    : hasInput
                      ? "shadow-sm"
                      : "opacity-50",
                )}
                onClick={
                  isStreaming && !hasInput
                    ? () => void cancelExecution(activeTabId)
                    : handleSend
                }
                disabled={
                  !isStreaming && (!hasInput || !providerSelectionReady)
                }
              >
                {isStreaming && !hasInput ? (
                  <SquareIcon className="size-3.5 fill-current" />
                ) : (
                  <ArrowUpIcon className="size-4" />
                )}
              </TooltipIconButton>
            </div>
          </div>
        )}

        {showComposerHints && (
          <div className="mx-1 flex flex-wrap items-center gap-1.5 px-1 pb-0.5">
            {/* The /-command and @-mention actions live in the toolbar below;
                here we only hint at the affordances to avoid duplicate controls. */}
            <span className="text-[10px] text-muted-foreground">
              <span className="font-mono text-muted-foreground">/</span>{" "}
              commands ·{" "}
              <span className="font-mono text-muted-foreground">@</span> mention
              files · paste images · drag files
            </span>
          </div>
        )}

        <div className="mt-0.5 flex items-center gap-2 border-border/40 border-t px-1 py-1">
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            <TooltipIconButton
              tooltip="Attach files (or paste images)"
              side="top"
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              onClick={handleAttachFiles}
              disabled={!projectRoot}
            >
              <PaperclipIcon className="size-4" />
            </TooltipIconButton>
            <TooltipIconButton
              tooltip="Slash commands"
              side="top"
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              onClick={openSlashPicker}
            >
              <CommandIcon className="size-4" />
            </TooltipIconButton>
            <TooltipIconButton
              tooltip="Mention a project file"
              side="top"
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              onClick={openMentionPicker}
              disabled={!projectRoot}
            >
              <AtSignIcon className="size-4" />
            </TooltipIconButton>
            {aiPromptImprove && canUseAiAssist() && (
              <TooltipIconButton
                tooltip="Improve my prompt with AI"
                side="top"
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                onClick={() => void handleImprovePrompt()}
                disabled={!hasInput || improvingPrompt}
              >
                {improvingPrompt ? (
                  <Loader2Icon className="size-4 animate-spin" />
                ) : (
                  <WandSparklesIcon className="size-4" />
                )}
              </TooltipIconButton>
            )}
            <button
              ref={modelButtonRef}
              type="button"
              onClick={() => setModelPickerOpen((v) => !v)}
              title={
                isNativeOllama
                  ? `Ollama model · ${chatModelLabel}`
                  : isNativeGroq
                    ? `Groq model · ${chatModelLabel}`
                    : isNativeApi
                      ? `API model · ${chatModelLabel}`
                      : isCursorCli
                        ? "Cursor CLI agent"
                        : `Switch provider or model · ${effortFullLabel(effortLevel)} effort`
              }
              aria-label={
                isNativeOllama
                  ? `Ollama model, ${chatModelLabel}`
                  : isNativeGroq
                    ? `Groq model, ${chatModelLabel}`
                    : isNativeApi
                      ? `API model, ${chatModelLabel}`
                      : isCursorCli
                        ? "Cursor CLI agent"
                        : `Switch provider or model, ${effortFullLabel(effortLevel)} effort`
              }
              aria-haspopup="menu"
              aria-expanded={modelPickerOpen}
              className={cn(
                "flex h-8 min-w-0 max-w-[min(100%,14rem)] items-center gap-1.5 rounded-full border border-transparent px-2.5 text-muted-foreground text-xs transition-colors hover:border-border/60 hover:bg-muted/60 hover:text-foreground",
                modelPickerOpen &&
                  "border-border/60 bg-muted/60 text-foreground",
              )}
            >
              {isNativeOllama ? (
                <>
                  {ollamaIconSrc ? (
                    <img
                      src={ollamaIconSrc}
                      alt=""
                      className="size-3.5 shrink-0 object-contain"
                    />
                  ) : (
                    <SparklesIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="shrink-0 truncate font-medium">Ollama</span>
                  <span className="truncate text-muted-foreground">
                    · {chatModelLabel}
                  </span>
                  {selectedResolvedCaps && (
                    <span
                      className="hidden rounded bg-muted px-1 py-px font-medium text-[10px] text-muted-foreground sm:inline"
                      title={
                        selectedResolvedCaps.source === "api"
                          ? "Capabilities from Ollama /api/show"
                          : "Capabilities guessed from model name"
                      }
                    >
                      {selectedResolvedCaps.source === "api"
                        ? "detected"
                        : "guessed"}
                    </span>
                  )}
                  {chatOnlyMode && (
                    <span className="rounded bg-info/15 px-1 py-px font-medium text-[10px] text-info uppercase tracking-wide">
                      Chat-only
                    </span>
                  )}
                  <ChevronDownIcon className="size-3 shrink-0" />
                </>
              ) : isNativeGroq ? (
                <>
                  <SparklesIcon className="size-3.5 shrink-0" />
                  <span className="shrink-0 truncate font-medium">Groq</span>
                  <span className="truncate text-muted-foreground">
                    · {chatModelLabel}
                  </span>
                  <ChevronDownIcon className="size-3 shrink-0" />
                </>
              ) : isCursorCli ? (
                <>
                  {cursorIconSrc ? (
                    <img
                      src={cursorIconSrc}
                      alt=""
                      className="size-3.5 shrink-0 object-contain"
                    />
                  ) : (
                    <SparklesIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="shrink-0 truncate font-medium">Cursor</span>
                  <ChevronDownIcon className="size-3 shrink-0" />
                </>
              ) : selectedProviderCredential ? (
                <>
                  {selectedProviderIconSrc ? (
                    <img
                      src={selectedProviderIconSrc}
                      alt=""
                      className="size-3.5 shrink-0 object-contain"
                    />
                  ) : (
                    <SparklesIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="shrink truncate font-medium">
                    {selectedProviderDisplayName}
                  </span>
                  <span className="truncate text-muted-foreground">
                    · {directProviderModel}
                  </span>
                  <span
                    className="rounded bg-muted px-1 py-px font-medium text-[10px] text-muted-foreground"
                    title={`${effortFullLabel(effortLevel)} effort`}
                  >
                    {effortShortLabel(effortLevel)}
                  </span>
                  <ChevronDownIcon className="size-3 shrink-0" />
                </>
              ) : showClaudeProvider ? (
                <>
                  {claudeCodeIconSrc ? (
                    <img
                      src={claudeCodeIconSrc}
                      alt=""
                      className="size-3.5 shrink-0 object-contain"
                    />
                  ) : (
                    <SparklesIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="shrink-0 truncate font-medium">
                    Claude Code
                  </span>
                  <span className="truncate text-muted-foreground">
                    · {claudeModelDisplayName(selectedModel)}
                  </span>
                  <span
                    className="rounded bg-muted px-1 py-px font-medium text-[10px] text-muted-foreground"
                    title={`${effortFullLabel(effortLevel)} effort`}
                  >
                    {effortShortLabel(effortLevel)}
                  </span>
                  <ChevronDownIcon className="size-3 shrink-0" />
                </>
              ) : (
                <>
                  <SparklesIcon className="size-3.5 shrink-0" />
                  <span className="truncate font-medium">Provider</span>
                  <span className="truncate text-muted-foreground">
                    {setupStatus === "checking" ? "Loading…" : "Select"}
                  </span>
                  <ChevronDownIcon className="size-3 shrink-0" />
                </>
              )}
            </button>
            {isStreaming && (
              <span className="hidden items-center gap-1.5 pl-1 text-[10px] text-muted-foreground sm:flex">
                <span className="relative flex size-1.5">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/50" />
                  <span className="relative inline-flex size-1.5 rounded-full bg-primary" />
                </span>
                Responding
              </span>
            )}
            <ContextUsageIndicator
              modelContextLength={selectedModelCapabilities?.contextLength}
            />
          </div>

          <span className="hidden shrink-0 text-[10px] text-muted-foreground lg:inline">
            {isStreaming ? "Enter to queue" : "Enter · Shift+Enter"}
          </span>
        </div>
      </div>
    </div>
  );
};

export const ChatComposer: FC<{ isOpen?: boolean }> = memo(ChatComposerInner);
