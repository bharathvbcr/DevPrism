import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangleIcon,
  InfoIcon,
  SparklesIcon,
  CheckCircle2Icon,
  XCircleIcon,
  DownloadIcon,
  Loader2Icon,
  KeyRoundIcon,
  SearchIcon,
  SettingsIcon,
  ZapIcon,
  UserIcon,
  FileTextIcon,
  MonitorIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SunIcon,
  MoonIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { PersonalizationSettings } from "./personalization-settings";
import { SettingsAiFeatures } from "./settings-ai-features";
import { SettingsToggleRow } from "@/components/settings-toggle-row";
import { SetupErrorCallout } from "@/components/setup-error-callout";
import { createLogger } from "@/lib/debug/logger";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  invokeSetup,
  listenSetup,
  type SetupError,
} from "@/lib/runtime/setup-client";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import {
  getOllamaBaseUrl,
  resolveOllamaCredential,
  type OllamaModelInfo,
} from "@/lib/ollama";
import { useOllamaStatus } from "@/hooks/use-ollama-status";
import { OllamaSetupHints } from "@/components/ollama-setup-hints";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { useUpdateStore } from "@/stores/update-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
  AGENT_BACKENDS,
  type AgentBackend,
  isNativeApiBackend,
  isNativeGroqBackend,
  isNativeOllamaBackend,
  isNativeOpenAiCompatBackend,
  isCursorCliBackend,
} from "@/lib/agent-backend";
import { GROQ_DEFAULT_MODEL } from "@/stores/groq-setup-store";
import {
  type SettingsDetailSection,
  useSpacesStore,
} from "@/stores/spaces-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Toggle } from "@/components/ui/toggle";
import { SettingsField, SettingsFieldGroup } from "@/components/settings-field";
import { ClaudeSetup } from "./claude-setup";
import { GroqSetup } from "./groq-setup";
import { CursorSetup } from "./cursor-setup";
import { cn } from "@/lib/utils";

const SETTINGS_NAV: Array<{
  id: SettingsDetailSection;
  label: string;
  meta: string;
  keywords: string;
  icon: LucideIcon;
}> = [
  {
    id: "provider",
    label: "Provider",
    meta: "Ollama / Claude / API",
    keywords: "provider ollama claude api model native agent credentials",
    icon: KeyRoundIcon,
  },
  {
    id: "environment",
    label: "Environment",
    meta: "Python / Skills",
    keywords: "environment python uv skills dev engine setup",
    icon: CheckCircle2Icon,
  },
  {
    id: "ai",
    label: "AI Features",
    meta: "Predictive / Grammar",
    keywords:
      "ai assist grammar predictive summarize command palette vision caption writing enable master toggle",
    icon: SparklesIcon,
  },
  {
    id: "personalization",
    label: "Personalization",
    meta: "User Profile / Tone",
    keywords:
      "personalization profile name role affiliation research interests writing style",
    icon: UserIcon,
  },
  {
    id: "editor",
    label: "Editor",
    meta: "Vim / Spell check",
    keywords: "editor vim spell keybindings proofread modal",
    icon: FileTextIcon,
  },
  {
    id: "appearance",
    label: "Appearance",
    meta: "Preview / Home screen",
    keywords: "appearance theme dark pdf preview homepage project cards date",
    icon: MonitorIcon,
  },
  {
    id: "compilation",
    label: "Compilation",
    meta: "Engine / Auto-compile / Preview",
    keywords:
      "compilation compile tectonic texlive pdf preview auto-compile dark mode",
    icon: ZapIcon,
  },
];

const AUTO_OLLAMA_MODEL_VALUE = "__auto__";

const SETTINGS_NAV_BY_ID = Object.fromEntries(
  SETTINGS_NAV.map((item) => [item.id, item]),
) as Record<SettingsDetailSection, (typeof SETTINGS_NAV)[number]>;

const settingsLog = createLogger("settings");

interface SettingsDialogProps {
  open: boolean;
  appVersion: string;
  /** Render inside ProjectPicker ("embedded", default) or inside the root modal ("modal"). */
  variant?: "embedded" | "modal";
  /** Optional section to focus when opened (used by the root Settings modal). */
  initialSection?: SettingsDetailSection | null;
}

/**
 * Settings content shared between the embedded ProjectPicker view and the
 * root Settings modal overlay. Ollama model/status polling is gated on `open`
 * so hidden instances perform no background network work.
 */
export function SettingsDialog({
  open,
  appVersion,
  variant = "embedded",
  initialSection = null,
}: SettingsDialogProps) {
  const { theme, setTheme } = useTheme();
  const [settingsDetailSection, setSettingsDetailSection] =
    useState<SettingsDetailSection>("provider");
  const [settingsSearchQuery, setSettingsSearchQuery] = useState("");
  const agentBackend = useSettingsStore((s) => s.agentBackend);
  const setAgentBackend = useSettingsStore((s) => s.setAgentBackend);
  const nativeGroqModel = useSettingsStore((s) => s.nativeGroqModel);
  const setNativeGroqModel = useSettingsStore((s) => s.setNativeGroqModel);
  const cursorAcpPreferred = useSettingsStore((s) => s.cursorAcpPreferred);
  const setCursorAcpPreferred = useSettingsStore(
    (s) => s.setCursorAcpPreferred,
  );
  const nativeAgentEnabled = isNativeOllamaBackend(agentBackend);
  const aiAssistEnabled = useSettingsStore((s) => s.aiAssistEnabled);
  const nativeNumCtx = useSettingsStore((s) => s.nativeNumCtx);
  const setNativeNumCtx = useSettingsStore((s) => s.setNativeNumCtx);
  const nativeTemperature = useSettingsStore((s) => s.nativeTemperature);
  const setNativeTemperature = useSettingsStore((s) => s.setNativeTemperature);
  const nativeKeepAlive = useSettingsStore((s) => s.nativeKeepAlive);
  const setNativeKeepAlive = useSettingsStore((s) => s.setNativeKeepAlive);
  const [nativeKeepAliveError, setNativeKeepAliveError] = useState<
    string | null
  >(null);
  const nativeOllamaModel = useSettingsStore((s) => s.nativeOllamaModel);
  const setNativeOllamaModel = useSettingsStore((s) => s.setNativeOllamaModel);
  const embedModel = useSettingsStore((s) => s.embedModel);
  const setEmbedModel = useSettingsStore((s) => s.setEmbedModel);
  const embedBaseUrl = useSettingsStore((s) => s.embedBaseUrl);
  const setEmbedBaseUrl = useSettingsStore((s) => s.setEmbedBaseUrl);
  const openAiCredentials = useClaudeSetupStore((s) => s.openAiCredentials);
  const [settingsOllamaModels, setSettingsOllamaModels] = useState<
    OllamaModelInfo[]
  >([]);
  const [settingsOllamaModelsLoading, setSettingsOllamaModelsLoading] =
    useState(false);
  const [settingsOllamaModelsError, setSettingsOllamaModelsError] =
    useState<SetupError | null>(null);
  const settingsOllamaBaseUrl = useMemo(
    () => getOllamaBaseUrl(resolveOllamaCredential(openAiCredentials, null)),
    [openAiCredentials],
  );
  const compilerBackend = useSettingsStore((s) => s.compilerBackend);
  const setCompilerBackend = useSettingsStore((s) => s.setCompilerBackend);
  const autoCompile = useSettingsStore((s) => s.autoCompile);
  const setAutoCompile = useSettingsStore((s) => s.setAutoCompile);
  const pdfDarkMode = useSettingsStore((s) => s.pdfDarkMode);
  const setPdfDarkMode = useSettingsStore((s) => s.setPdfDarkMode);
  const vimMode = useSettingsStore((s) => s.vimMode);
  const setVimMode = useSettingsStore((s) => s.setVimMode);
  const spellCheck = useSettingsStore((s) => s.spellCheck);
  const setSpellCheck = useSettingsStore((s) => s.setSpellCheck);
  const homepageDateField = useSettingsStore((s) => s.homepageDateField);
  const setHomepageDateField = useSettingsStore((s) => s.setHomepageDateField);

  const filteredSettingsNav = useMemo(() => {
    const q = settingsSearchQuery.trim().toLowerCase();
    if (!q) return SETTINGS_NAV;
    return SETTINGS_NAV.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.meta.toLowerCase().includes(q) ||
        item.keywords.includes(q),
    );
  }, [settingsSearchQuery]);

  useEffect(() => {
    if (filteredSettingsNav.length === 0) return;
    if (
      !filteredSettingsNav.some((item) => item.id === settingsDetailSection)
    ) {
      setSettingsDetailSection(filteredSettingsNav[0].id);
    }
  }, [filteredSettingsNav, settingsDetailSection]);

  useEffect(() => {
    if (!open) {
      if (variant === "modal") {
        setSettingsSearchQuery("");
      }
      return;
    }
    if (initialSection) {
      setSettingsSearchQuery("");
      setSettingsDetailSection(initialSection);
      return;
    }
    const pending = useSpacesStore.getState().pendingSettingsDetailSection;
    if (pending) {
      setSettingsSearchQuery("");
      setSettingsDetailSection(pending);
      useSpacesStore.getState().setPendingSettingsDetailSection(null);
    }
  }, [open, initialSection, variant]);

  const shouldPollOllama =
    open && nativeAgentEnabled && settingsDetailSection === "provider";

  useEffect(() => {
    if (!shouldPollOllama) return;

    let cancelled = false;
    setSettingsOllamaModelsLoading(true);
    setSettingsOllamaModelsError(null);
    void invokeSetup<OllamaModelInfo[]>(
      "list_ollama_models",
      { baseUrl: settingsOllamaBaseUrl.trim() || null },
      {
        toolName: "Ollama",
        action: "check",
        logger: settingsLog,
      },
    )
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setSettingsOllamaModels([]);
          setSettingsOllamaModelsError(res.error);
          return;
        }
        setSettingsOllamaModels(Array.isArray(res.data) ? res.data : []);
      })
      .finally(() => {
        if (!cancelled) setSettingsOllamaModelsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [shouldPollOllama, settingsOllamaBaseUrl]);

  const chatOllamaModels = useMemo(
    () => (settingsOllamaModels ?? []).filter((model) => model.chatCapable),
    [settingsOllamaModels],
  );
  const { status: settingsOllamaStatus, refresh: refreshSettingsOllamaStatus } =
    useOllamaStatus(settingsOllamaBaseUrl, shouldPollOllama);

  const reloadSettingsOllamaModels = useCallback(() => {
    setSettingsOllamaModelsLoading(true);
    setSettingsOllamaModelsError(null);
    void invokeSetup<OllamaModelInfo[]>(
      "list_ollama_models",
      { baseUrl: settingsOllamaBaseUrl.trim() || null },
      {
        toolName: "Ollama",
        action: "check",
        logger: settingsLog,
      },
    )
      .then((res) => {
        if (!res.ok) {
          setSettingsOllamaModels([]);
          setSettingsOllamaModelsError(res.error);
          return;
        }
        setSettingsOllamaModels(Array.isArray(res.data) ? res.data : []);
      })
      .finally(() => setSettingsOllamaModelsLoading(false));
    void refreshSettingsOllamaStatus();
  }, [refreshSettingsOllamaStatus, settingsOllamaBaseUrl]);

  const tabsListRef = useRef<HTMLDivElement | null>(null);
  const tabTriggerRefs = useRef<
    Partial<Record<SettingsDetailSection, HTMLButtonElement | null>>
  >({});
  const [canScrollTabsLeft, setCanScrollTabsLeft] = useState(false);
  const [canScrollTabsRight, setCanScrollTabsRight] = useState(false);

  const updateTabScrollState = useCallback(() => {
    const list = tabsListRef.current;
    if (!list) {
      setCanScrollTabsLeft(false);
      setCanScrollTabsRight(false);
      return;
    }
    const maxScrollLeft = Math.max(0, list.scrollWidth - list.clientWidth);
    setCanScrollTabsLeft(list.scrollLeft > 2);
    setCanScrollTabsRight(maxScrollLeft - list.scrollLeft > 2);
  }, []);

  const scrollActiveTabIntoView = useCallback(() => {
    const list = tabsListRef.current;
    const activeTab = tabTriggerRefs.current[settingsDetailSection];
    if (!list || !activeTab) {
      updateTabScrollState();
      return;
    }

    const listRect = list.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    const maxScrollLeft = Math.max(0, list.scrollWidth - list.clientWidth);

    if (listRect.width > 0 && tabRect.width > 0 && maxScrollLeft > 0) {
      const clearance = 36;
      const visibleLeft = listRect.left + clearance;
      const visibleRight = listRect.right - clearance;
      if (tabRect.left < visibleLeft) {
        const delta = tabRect.left - visibleLeft;
        list.scrollLeft = Math.max(0, list.scrollLeft + delta);
      } else if (tabRect.right > visibleRight) {
        const delta = tabRect.right - visibleRight;
        list.scrollLeft = Math.min(maxScrollLeft, list.scrollLeft + delta);
      }
    } else if (typeof activeTab.scrollIntoView === "function") {
      activeTab.scrollIntoView({ inline: "nearest", block: "nearest" });
    }

    updateTabScrollState();
  }, [settingsDetailSection, updateTabScrollState]);

  const scrollTabsByDirection = useCallback(
    (direction: -1 | 1) => {
      const list = tabsListRef.current;
      if (!list) return;
      const step = Math.max(160, Math.round(list.clientWidth * 0.6));
      const delta = direction * step;
      if (typeof list.scrollBy === "function") {
        list.scrollBy({ left: delta, behavior: "smooth" });
      } else {
        list.scrollLeft = Math.max(
          0,
          Math.min(
            list.scrollWidth - list.clientWidth,
            list.scrollLeft + delta,
          ),
        );
      }
      updateTabScrollState();
    },
    [updateTabScrollState],
  );

  useEffect(() => {
    if (!open || filteredSettingsNav.length === 0) {
      setCanScrollTabsLeft(false);
      setCanScrollTabsRight(false);
      return;
    }

    const frameId = requestAnimationFrame(() => {
      scrollActiveTabIntoView();
    });

    const handleResize = () => {
      scrollActiveTabIntoView();
    };
    window.addEventListener("resize", handleResize);

    const list = tabsListRef.current;
    const resizeObserver =
      typeof ResizeObserver !== "undefined" && list
        ? new ResizeObserver(() => {
            scrollActiveTabIntoView();
          })
        : null;
    if (resizeObserver && list) {
      resizeObserver.observe(list);
    }

    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("resize", handleResize);
      resizeObserver?.disconnect();
    };
  }, [open, filteredSettingsNav.length, scrollActiveTabIntoView]);

  if (!open) return null;

  const selectedOllamaModelMissing =
    Boolean(nativeOllamaModel) &&
    !chatOllamaModels.some((model) => model.name === nativeOllamaModel);

  return (
    <div
      className={cn(
        "flex w-full flex-col",
        variant === "modal"
          ? "gap-5 px-5 py-4 sm:px-6 sm:py-5"
          : "mx-auto max-w-6xl gap-6 px-6 py-6 sm:px-8 sm:py-7",
      )}
    >
      <Tabs
        value={settingsDetailSection}
        onValueChange={(value) =>
          setSettingsDetailSection(value as SettingsDetailSection)
        }
        className="w-full gap-6"
      >
        <div className="flex flex-col gap-3 border-border/60 border-b pb-4 lg:flex-row lg:items-center lg:justify-between">
          {filteredSettingsNav.length > 0 ? (
            <div className="relative flex min-w-0 max-w-full items-center lg:flex-1">
              {canScrollTabsLeft && (
                <div
                  data-slot="settings-tabs-fade-left"
                  className="pointer-events-none absolute inset-y-px left-px z-10 flex items-center rounded-l-[7px] bg-gradient-to-r from-background via-background/95 to-transparent pr-4 pl-1"
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label="Scroll settings tabs left"
                    onClick={() => scrollTabsByDirection(-1)}
                    className="pointer-events-auto flex size-6 items-center justify-center rounded-md border border-border/70 bg-background text-muted-foreground shadow-xs transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
              <TabsList
                ref={tabsListRef}
                aria-label="Settings sections"
                onScroll={updateTabScrollState}
                className="h-9 max-w-full flex-nowrap justify-start gap-0.5 overflow-x-auto rounded-lg border border-border/60 bg-muted/40 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {filteredSettingsNav.map((item) => (
                  <TabsTrigger
                    key={item.id}
                    ref={(node) => {
                      tabTriggerRefs.current[item.id] = node;
                    }}
                    value={item.id}
                    className="shrink-0 gap-1.5 px-2.5 py-1 text-xs data-[state=active]:border-border/70 data-[state=active]:bg-background"
                  >
                    <item.icon className="size-3.5 shrink-0" />
                    <span>{item.label}</span>
                  </TabsTrigger>
                ))}
              </TabsList>
              {canScrollTabsRight && (
                <div
                  data-slot="settings-tabs-fade-right"
                  className="pointer-events-none absolute inset-y-px right-px z-10 flex items-center rounded-r-[7px] bg-gradient-to-l from-background via-background/95 to-transparent pr-1 pl-4"
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label="Scroll settings tabs right"
                    onClick={() => scrollTabsByDirection(1)}
                    className="pointer-events-auto flex size-6 items-center justify-center rounded-md border border-border/70 bg-background text-muted-foreground shadow-xs transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div />
          )}
          <div className="relative w-full shrink-0 lg:w-48 2xl:w-56">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              aria-label="Search settings"
              value={settingsSearchQuery}
              onChange={(e) => setSettingsSearchQuery(e.target.value)}
              placeholder="Search settings…"
              className="h-8 bg-background/50 pr-2 pl-8 text-xs md:text-xs"
            />
          </div>
        </div>

        {filteredSettingsNav.length === 0 ? (
          <div className="rounded-xl border border-border/60 bg-muted/10 px-5 py-8 text-center text-muted-foreground text-sm">
            No settings match your search.
          </div>
        ) : (
          <div className="min-w-0">
            <TabsContent value="provider" className="mt-0">
              <SettingsPanel
                title="Provider"
                subtitle={SETTINGS_NAV_BY_ID.provider.meta}
                icon={KeyRoundIcon}
                contentClassName="p-0"
              >
                <div className="border-border/60 border-b p-5">
                  <SettingsField
                    id="agent-backend-select"
                    label="Agent backend"
                    labelClassName="text-foreground text-sm"
                    description={
                      <>
                        Choose which runtime powers chat: local Ollama, Groq
                        API, Claude Code CLI, or Cursor CLI.{" "}
                        <a
                          href="https://github.com/bharathvbcr/DevPrism/blob/main/docs/NATIVE_AGENT.md"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-foreground underline underline-offset-2 hover:text-primary"
                        >
                          Learn more
                        </a>
                      </>
                    }
                    helperText={
                      AGENT_BACKENDS.find((b) => b.id === agentBackend)
                        ?.description
                    }
                  >
                    {(fieldProps) => (
                      <Select
                        value={agentBackend}
                        onValueChange={(value) =>
                          setAgentBackend(value as AgentBackend)
                        }
                      >
                        <SelectTrigger
                          {...fieldProps}
                          className="w-full max-w-md"
                        >
                          <SelectValue placeholder="Select agent backend" />
                        </SelectTrigger>
                        <SelectContent>
                          {AGENT_BACKENDS.map((backend) => (
                            <SelectItem key={backend.id} value={backend.id}>
                              {backend.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </SettingsField>
                </div>
                {isNativeOllamaBackend(agentBackend) && (
                  <SettingsFieldGroup
                    columns={4}
                    className="border-border/60 border-b p-5"
                    description="Larger context = more memory/VRAM. Lower temperature = more deterministic edits. keep_alive sets how long the model stays in memory between turns."
                  >
                    <SettingsField
                      label="Chat model"
                      helperText={
                        settingsOllamaModelsLoading
                          ? `Loading models from ${settingsOllamaBaseUrl}…`
                          : undefined
                      }
                      error={
                        !settingsOllamaModelsLoading &&
                        settingsOllamaModelsError ? (
                          <SetupErrorCallout
                            error={settingsOllamaModelsError}
                            onRetry={reloadSettingsOllamaModels}
                            className="mt-1"
                          />
                        ) : undefined
                      }
                    >
                      {(fieldProps) => (
                        <Select
                          value={nativeOllamaModel ?? AUTO_OLLAMA_MODEL_VALUE}
                          disabled={settingsOllamaModelsLoading}
                          onValueChange={(value) =>
                            setNativeOllamaModel(
                              value === AUTO_OLLAMA_MODEL_VALUE ? null : value,
                            )
                          }
                        >
                          <SelectTrigger {...fieldProps} className="w-full">
                            <SelectValue
                              placeholder={
                                settingsOllamaModelsLoading
                                  ? "Loading models…"
                                  : "Auto (first chat model)"
                              }
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={AUTO_OLLAMA_MODEL_VALUE}>
                              Auto (first chat model)
                            </SelectItem>
                            {selectedOllamaModelMissing &&
                              nativeOllamaModel && (
                                <SelectItem value={nativeOllamaModel}>
                                  {nativeOllamaModel}
                                </SelectItem>
                              )}
                            {chatOllamaModels.map((model) => (
                              <SelectItem key={model.name} value={model.name}>
                                {model.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingsField>
                    <SettingsField label="Context window (num_ctx)">
                      {(fieldProps) => (
                        <Input
                          {...fieldProps}
                          type="number"
                          min={512}
                          step={512}
                          value={nativeNumCtx}
                          onChange={(e) =>
                            setNativeNumCtx(Number(e.target.value))
                          }
                        />
                      )}
                    </SettingsField>
                    <SettingsField label="Temperature">
                      {(fieldProps) => (
                        <Input
                          {...fieldProps}
                          type="number"
                          min={0}
                          max={2}
                          step={0.1}
                          value={nativeTemperature}
                          onChange={(e) =>
                            setNativeTemperature(Number(e.target.value))
                          }
                        />
                      )}
                    </SettingsField>
                    <SettingsField
                      label="Keep model loaded (keep_alive)"
                      helperText="e.g. 10m, 0 to unload, -1 to keep loaded"
                      error={nativeKeepAliveError}
                    >
                      {(fieldProps) => (
                        <Input
                          {...fieldProps}
                          // Remount when the sanitized value changes so a
                          // rejected entry visibly snaps back to the default.
                          key={nativeKeepAlive}
                          type="text"
                          defaultValue={nativeKeepAlive}
                          placeholder="10m"
                          onFocus={() => setNativeKeepAliveError(null)}
                          onBlur={(e) => {
                            const entered = e.target.value;
                            setNativeKeepAlive(entered);
                            // If the store sanitized the entry to something
                            // different, surface why the field snapped back.
                            const sanitized =
                              useSettingsStore.getState().nativeKeepAlive;
                            setNativeKeepAliveError(
                              entered.trim() !== sanitized
                                ? `Reverted to ${sanitized} — use 10m, 0, or -1`
                                : null,
                            );
                          }}
                        />
                      )}
                    </SettingsField>
                  </SettingsFieldGroup>
                )}
                {isNativeOpenAiCompatBackend(agentBackend) && (
                  <SettingsFieldGroup
                    columns={1}
                    className="border-border/60 border-b p-5"
                    description={
                      isNativeGroqBackend(agentBackend)
                        ? "Requires a Groq API key in the provider setup below. Install the optional groq-code-cli for terminal use."
                        : "Uses the selected OpenAI-compatible credential (Groq, OpenRouter, Gemini, …) from provider setup below."
                    }
                  >
                    <SettingsField
                      label={
                        isNativeGroqBackend(agentBackend)
                          ? "Groq chat model"
                          : "API chat model"
                      }
                    >
                      {(fieldProps) => (
                        <Input
                          {...fieldProps}
                          type="text"
                          value={nativeGroqModel ?? ""}
                          placeholder={
                            isNativeGroqBackend(agentBackend)
                              ? GROQ_DEFAULT_MODEL
                              : "Uses credential model when empty"
                          }
                          onChange={(e) =>
                            setNativeGroqModel(e.target.value || null)
                          }
                          className="max-w-md"
                        />
                      )}
                    </SettingsField>
                  </SettingsFieldGroup>
                )}
                {agentBackend === "cursor-cli" && (
                  <div className="flex items-start gap-3 border-border/60 border-b px-5 py-4">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-sm">
                        Prefer ACP protocol
                      </div>
                      <p className="mt-0.5 text-muted-foreground text-xs">
                        Use Cursor&apos;s ACP client when available; fall back
                        to stream-json if ACP fails to start.
                      </p>
                    </div>
                    <Switch
                      checked={cursorAcpPreferred}
                      onCheckedChange={setCursorAcpPreferred}
                      aria-label="Prefer Cursor ACP"
                      className="mt-0.5"
                    />
                  </div>
                )}
                <SettingsFieldGroup
                  columns={2}
                  className="border-border/60 border-b p-5"
                  description="Ollama-compatible /api/embed server and model for the career knowledge base and semantic search. Each stored vector records the model that made it; changing the model re-embeds on the next backfill."
                >
                  <SettingsField label="Embedding model">
                    {(fieldProps) => (
                      <Input
                        {...fieldProps}
                        // Commit on blur and remount on the stored value, so the
                        // field shows what the store kept after normalizing.
                        key={embedModel ?? ""}
                        type="text"
                        defaultValue={embedModel ?? ""}
                        placeholder="Auto (first embedding model on the server)"
                        onBlur={(e) => setEmbedModel(e.target.value || null)}
                      />
                    )}
                  </SettingsField>
                  <SettingsField label="Embedding server">
                    {(fieldProps) => (
                      <Input
                        {...fieldProps}
                        key={embedBaseUrl ?? ""}
                        type="text"
                        defaultValue={embedBaseUrl ?? ""}
                        placeholder={settingsOllamaBaseUrl}
                        onBlur={(e) => setEmbedBaseUrl(e.target.value || null)}
                        className="font-mono"
                      />
                    )}
                  </SettingsField>
                </SettingsFieldGroup>
                {isNativeOllamaBackend(agentBackend) &&
                  settingsDetailSection === "provider" &&
                  (settingsOllamaModelsError ||
                    !settingsOllamaStatus?.connected ||
                    chatOllamaModels.length === 0) && (
                    <div className="border-border/60 border-b p-5">
                      <OllamaSetupHints
                        baseUrl={settingsOllamaBaseUrl}
                        onModelsChanged={reloadSettingsOllamaModels}
                        connected={Boolean(settingsOllamaStatus?.connected)}
                        chatModels={
                          settingsOllamaStatus?.chatModels ??
                          chatOllamaModels.length
                        }
                      />
                    </div>
                  )}
                <div className="flex items-center gap-3 border-border/60 border-b p-5">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-sm">AI writing assist</div>
                    <p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
                      Grammar hints, predictive text, summaries, compile assist,
                      and chat features — powered by Ollama or your configured
                      provider.{" "}
                      {aiAssistEnabled ? (
                        <span className="text-foreground">
                          Currently enabled.
                        </span>
                      ) : (
                        <span>Currently off.</span>
                      )}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 shrink-0 gap-1 px-2.5 text-xs"
                    onClick={() => setSettingsDetailSection("ai")}
                  >
                    AI Features
                    <ChevronRightIcon className="size-3.5" />
                  </Button>
                </div>
                {isNativeGroqBackend(agentBackend) && (
                  <GroqSetup variant="embedded" />
                )}
                {isNativeApiBackend(agentBackend) && (
                  <p className="border-border/60 border-b px-5 py-3 text-muted-foreground text-xs">
                    Add a Groq, OpenRouter, or Gemini credential below, then
                    select it in the chat composer. Native API talks to that
                    endpoint directly (no Claude CLI).
                  </p>
                )}
                {isCursorCliBackend(agentBackend) && (
                  <CursorSetup variant="embedded" />
                )}
                <ClaudeSetup variant="embedded" />
              </SettingsPanel>
            </TabsContent>
            <TabsContent value="environment" className="mt-0">
              <SettingsPanel
                title="Environment"
                subtitle={SETTINGS_NAV_BY_ID.environment.meta}
                icon={CheckCircle2Icon}
                contentClassName="p-0"
              >
                <EnvironmentStatus appVersion={appVersion} />
              </SettingsPanel>
            </TabsContent>
            <TabsContent value="ai" className="mt-0">
              <SettingsPanel
                title="AI Features"
                subtitle={SETTINGS_NAV_BY_ID.ai.meta}
                icon={SparklesIcon}
                contentClassName="p-0"
              >
                <SettingsAiFeatures searchQuery={settingsSearchQuery} />
              </SettingsPanel>
            </TabsContent>
            <TabsContent value="personalization" className="mt-0">
              <SettingsPanel
                title="Personalization"
                subtitle={SETTINGS_NAV_BY_ID.personalization.meta}
                icon={UserIcon}
                contentClassName="p-0"
              >
                <PersonalizationSettings searchQuery={settingsSearchQuery} />
              </SettingsPanel>
            </TabsContent>
            <TabsContent value="editor" className="mt-0">
              <SettingsPanel
                title="Editor"
                subtitle={SETTINGS_NAV_BY_ID.editor.meta}
                icon={FileTextIcon}
                contentClassName="p-0"
              >
                <SettingsToggleRow
                  checked={vimMode}
                  onChange={setVimMode}
                  title="Vim mode"
                  description="Modal editing in the LaTeX source view (hjkl navigation, normal / insert modes). Also toggled from the editor toolbar."
                  className="border-border/60 border-b"
                />
                <SettingsToggleRow
                  checked={spellCheck}
                  onChange={setSpellCheck}
                  title="Spell check"
                  description="Underline misspelled words in the source editor. Also toggled from the editor toolbar."
                />
              </SettingsPanel>
            </TabsContent>
            <TabsContent value="appearance" className="mt-0">
              <SettingsPanel
                title="Appearance"
                subtitle={SETTINGS_NAV_BY_ID.appearance.meta}
                icon={MonitorIcon}
                contentClassName="p-0"
              >
                <div className="border-border/60 border-b px-4 py-4">
                  <p className="font-medium text-sm">Interface theme</p>
                  <p className="mt-1 text-muted-foreground text-xs leading-relaxed">
                    Select your preferred interface appearance: Light, Dark, or
                    System.
                  </p>
                  <div
                    className="mt-3 inline-flex rounded-lg border border-input p-0.5"
                    role="group"
                    aria-label="Interface theme"
                  >
                    {[
                      { value: "light", label: "Light", icon: SunIcon },
                      { value: "dark", label: "Dark", icon: MoonIcon },
                      { value: "system", label: "System", icon: MonitorIcon },
                    ].map((option) => (
                      <Toggle
                        key={option.value}
                        size="sm"
                        pressed={theme === option.value}
                        onPressedChange={() => setTheme(option.value)}
                        className={cn(
                          "h-8 min-w-0 gap-1.5 rounded-md px-3 text-xs shadow-none",
                          theme === option.value
                            ? "bg-accent font-medium text-accent-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <option.icon className="size-3.5" />
                        {option.label}
                      </Toggle>
                    ))}
                  </div>
                </div>
                <SettingsToggleRow
                  checked={pdfDarkMode}
                  onChange={setPdfDarkMode}
                  title="Dark PDF preview"
                  description="Invert the rendered PDF for a dark-friendly page (dark background, light ink). Affects the on-screen preview only — the exported PDF is unchanged."
                  className="border-border/60 border-b"
                />
                <div className="p-4">
                  <p className="font-medium text-sm">
                    Home screen project cards
                  </p>
                  <p className="mt-0.5 text-muted-foreground text-xs">
                    Choose which date appears on each project card.
                  </p>
                  <div
                    className="mt-3 inline-flex rounded-lg border border-input p-0.5"
                    role="group"
                    aria-label="Date shown on project cards"
                  >
                    {(
                      [
                        { value: "modified", label: "Last edited" },
                        { value: "created", label: "Created" },
                      ] as const
                    ).map((option) => (
                      <Toggle
                        key={option.value}
                        size="sm"
                        pressed={homepageDateField === option.value}
                        onPressedChange={() =>
                          setHomepageDateField(option.value)
                        }
                        className={cn(
                          "h-8 min-w-0 rounded-md px-3 shadow-none",
                          homepageDateField === option.value
                            ? "bg-muted text-foreground data-[state=on]:bg-muted data-[state=on]:text-foreground"
                            : "text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=off]:hover:bg-transparent",
                        )}
                      >
                        {option.label}
                      </Toggle>
                    ))}
                  </div>
                </div>
              </SettingsPanel>
            </TabsContent>
            <TabsContent value="compilation" className="mt-0">
              <SettingsPanel
                title="Compilation"
                subtitle={SETTINGS_NAV_BY_ID.compilation.meta}
                icon={ZapIcon}
                contentClassName="p-0"
              >
                <SettingsFieldGroup
                  columns={1}
                  className="border-border/60 border-b p-5"
                >
                  <SettingsField
                    label="Engine"
                    helperText="Tectonic is bundled and works offline. TeXLive uses your local installation (pdflatex / xelatex / lualatex)."
                  >
                    {(fieldProps) => (
                      <Select
                        value={compilerBackend}
                        onValueChange={(value) =>
                          setCompilerBackend(value as "tectonic" | "texlive")
                        }
                      >
                        <SelectTrigger {...fieldProps} className="w-48">
                          <SelectValue placeholder="Select engine" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="tectonic">Tectonic</SelectItem>
                          <SelectItem value="texlive">TeXLive</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  </SettingsField>
                </SettingsFieldGroup>
                <SettingsToggleRow
                  checked={autoCompile}
                  onChange={setAutoCompile}
                  title="Auto-compile on edit"
                  description={
                    <>
                      Automatically recompile the document a short moment after
                      you stop typing. When off, compile manually with the
                      toolbar button or{" "}
                      <kbd className="rounded bg-muted px-1">
                        Cmd/Ctrl+Enter
                      </kbd>
                      .
                    </>
                  }
                  className="border-border/60 border-b"
                />
              </SettingsPanel>
            </TabsContent>
          </div>
        )}
      </Tabs>
    </div>
  );
}

// ─── Environment Status (shown when Claude is ready) ───

interface SkillsStatus {
  installed: boolean;
  skill_count: number;
  location: string;
}

function SettingsPanel({
  title,
  subtitle,
  icon: Icon,
  contentClassName,
  children,
}: {
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  contentClassName?: string;
  children: ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-border/60 bg-muted/10">
      <div className="flex items-center gap-3 border-border/60 border-b px-5 py-4">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/30 text-muted-foreground">
          <Icon className="size-4" />
        </div>
        <div className="min-w-0">
          <h2 className="font-semibold text-sm">{title}</h2>
          {subtitle && (
            <p className="mt-0.5 text-muted-foreground text-xs">{subtitle}</p>
          )}
        </div>
      </div>
      <div className={cn("p-4", contentClassName)}>{children}</div>
    </section>
  );
}

function EnvironmentStatus({ appVersion }: { appVersion: string }) {
  const uvStatus = useUvSetupStore((s) => s.status);
  const uvVersion = useUvSetupStore((s) => s.version);
  const uvInstalling = useUvSetupStore((s) => s.isInstalling);
  const uvError = useUvSetupStore((s) => s.error);
  const uvSetupError = useUvSetupStore((s) => s.setupError);
  const checkUv = useUvSetupStore((s) => s.checkStatus);
  const installUv = useUvSetupStore((s) => s.install);
  const _finishUvInstall = useUvSetupStore((s) => s._finishInstall);

  const isDesktopRuntime = isTauri();
  const [skillsStatus, setSkillsStatus] = useState<SkillsStatus | null>(null);
  const [skillsError, setSkillsError] = useState<SetupError | null>(null);
  const [skillsInstalling, _setSkillsInstalling] = useState(false);
  const [showSkillsOnboarding, setShowSkillsOnboarding] = useState(false);

  const checkSkills = useCallback(async () => {
    const res = await invokeSetup<SkillsStatus>(
      "check_skills_installed",
      { projectPath: null },
      {
        toolName: "Scientific Skills",
        action: "check",
        logger: settingsLog,
      },
    );
    if (!res.ok) {
      setSkillsStatus(null);
      setSkillsError(res.error.desktopUnavailable ? null : res.error);
      return;
    }
    setSkillsStatus(res.data);
    setSkillsError(null);
  }, []);

  useEffect(() => {
    void checkUv();
    void checkSkills();
  }, [checkUv, checkSkills]);

  // Listen for uv install completion
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void listenSetup<boolean>(
      "uv-install-complete",
      (event) => {
        _finishUvInstall(event.payload);
      },
      { logger: settingsLog },
    ).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [_finishUvInstall]);

  // Lazy load skills onboarding
  const [OnboardingComponent, setOnboardingComponent] = useState<ComponentType<{
    onClose: () => void;
  }> | null>(null);

  useEffect(() => {
    if (showSkillsOnboarding && !OnboardingComponent) {
      import(
        "@/components/scientific-skills/scientific-skills-onboarding"
      ).then((mod) =>
        setOnboardingComponent(() => mod.ScientificSkillsOnboarding),
      );
    }
  }, [showSkillsOnboarding, OnboardingComponent]);

  const uvHasError = uvStatus === "error" && !uvInstalling;
  const skillsHasError = Boolean(skillsError) && !skillsInstalling;

  return (
    <>
      {!isDesktopRuntime && (
        <div className="flex items-center gap-2.5 border-border/60 border-b bg-muted/30 px-5 py-2.5 text-muted-foreground text-xs">
          <InfoIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span>
            Running in browser preview. Local Python, skills, and version checks
            require the DevPrism desktop app.
          </span>
        </div>
      )}

      <div className="divide-y divide-border/60">
        {/* Python (uv) */}
        <StatusRow
          status={
            uvStatus === "ready" ? "ok" : uvHasError ? "error" : "neutral"
          }
          label="Python (uv)"
          detail={
            uvInstalling
              ? "Installing..."
              : uvStatus === "ready"
                ? (uvVersion ?? "Installed")
                : uvStatus === "checking"
                  ? "Checking..."
                  : uvHasError
                    ? "Check failed"
                    : "Not installed"
          }
          detailTone={uvHasError ? "error" : "default"}
          action={
            uvStatus === "not-installed" && !uvInstalling
              ? { label: "Install", onClick: installUv }
              : uvInstalling
                ? { label: "Installing...", loading: true }
                : undefined
          }
          footer={
            uvHasError ? (
              <SetupErrorCallout
                error={
                  uvSetupError ??
                  uvError ??
                  "Couldn't check Python (uv) — click Install or retry."
                }
                onRetry={() => void checkUv()}
                onInstall={() => void installUv()}
              />
            ) : undefined
          }
        />

        {/* Scientific Skills */}
        <StatusRow
          status={
            skillsStatus?.installed
              ? "ok"
              : skillsHasError
                ? "error"
                : "neutral"
          }
          label="Scientific Skills"
          detail={
            skillsInstalling
              ? "Installing..."
              : skillsStatus?.installed
                ? `${skillsStatus.skill_count} skills`
                : skillsHasError
                  ? "Check failed"
                  : "Not installed"
          }
          detailTone={skillsHasError ? "error" : "default"}
          action={
            skillsInstalling
              ? { label: "Installing...", loading: true }
              : skillsHasError
                ? undefined
                : {
                    label: skillsStatus?.installed ? "Manage" : "Install",
                    onClick: () => setShowSkillsOnboarding(true),
                    icon: skillsStatus?.installed ? "settings" : "download",
                  }
          }
          footer={
            skillsHasError && skillsError ? (
              <SetupErrorCallout
                error={skillsError}
                onRetry={() => void checkSkills()}
                onInstall={() => setShowSkillsOnboarding(true)}
              />
            ) : undefined
          }
        />

        <StatusRow
          status={appVersion ? "ok" : "info"}
          label="DevPrism"
          detail={
            appVersion
              ? `v${appVersion}`
              : isDesktopRuntime
                ? "Version unavailable"
                : "Browser preview"
          }
        />

        <UpdateStatusRow />
      </div>

      {showSkillsOnboarding && OnboardingComponent && (
        <OnboardingComponent
          onClose={() => {
            setShowSkillsOnboarding(false);
            void checkSkills();
          }}
        />
      )}
    </>
  );
}

function StatusRow({
  ok,
  status,
  label,
  detail,
  detailTone = "default",
  action,
  footer,
}: {
  ok?: boolean;
  status?: "ok" | "neutral" | "error" | "info";
  label: string;
  detail: string;
  detailTone?: "default" | "error";
  action?: {
    label: string;
    onClick?: () => void;
    loading?: boolean;
    icon?: "download" | "key" | "settings";
  };
  footer?: ReactNode;
}) {
  const resolvedStatus = status ?? (ok ? "ok" : "neutral");

  return (
    <div className="px-4 py-3">
      <div className="flex min-h-7 min-w-0 items-center gap-3">
        <div
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md border",
            resolvedStatus === "ok" &&
              "border-success/20 bg-success/10 text-success-text",
            resolvedStatus === "error" &&
              "border-destructive/30 bg-destructive/5 text-destructive-text",
            (resolvedStatus === "neutral" || resolvedStatus === "info") &&
              "border-border/70 bg-muted/30 text-muted-foreground",
          )}
        >
          {resolvedStatus === "ok" ? (
            <CheckCircle2Icon className="size-3.5" />
          ) : resolvedStatus === "error" ? (
            <AlertTriangleIcon className="size-3.5" />
          ) : resolvedStatus === "info" ? (
            <InfoIcon className="size-3.5" />
          ) : (
            <XCircleIcon className="size-3.5" />
          )}
        </div>
        <div className="flex min-w-0 flex-1 items-baseline gap-3">
          <span
            className={cn(
              "w-32 shrink-0 truncate font-medium text-sm",
              resolvedStatus === "neutral"
                ? "text-muted-foreground"
                : "text-foreground",
            )}
          >
            {label}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-xs",
              detailTone === "error"
                ? "font-medium text-destructive-text"
                : "text-muted-foreground",
            )}
          >
            {detail}
          </span>
        </div>
        {action && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 rounded-md px-2.5 text-xs"
            onClick={action.onClick}
            disabled={action.loading}
          >
            {action.loading ? (
              <Loader2Icon className="mr-1 size-3 animate-spin" />
            ) : action.icon === "key" ? (
              <KeyRoundIcon className="mr-1 size-3" />
            ) : action.icon === "settings" ? (
              <SettingsIcon className="mr-1 size-3" />
            ) : (
              <DownloadIcon className="mr-1 size-3" />
            )}
            {action.label}
          </Button>
        )}
      </div>
      {footer && <div className="mt-2.5 pl-10">{footer}</div>}
    </div>
  );
}

/**
 * App-update status + manual check. Shares state with the startup update
 * notification (`useUpdateStore`), so an update noticed on launch can also be
 * installed from here, and a failed check is visible instead of silent.
 */
function UpdateStatusRow() {
  const status = useUpdateStore((s) => s.status);
  const checkForUpdate = useUpdateStore((s) => s.checkForUpdate);
  const installUpdate = useUpdateStore((s) => s.installUpdate);

  const detail = (() => {
    switch (status.state) {
      case "checking":
        return "Checking for updates...";
      case "up-to-date":
        return "Up to date";
      case "available":
        return `Version ${status.version} is available`;
      case "downloading":
        return `Downloading... ${status.percent}%`;
      case "installing":
        return "Installing...";
      case "ready":
        return "Restarting to apply the update...";
      case "error":
        return `Update check failed: ${status.message.slice(0, 160)}`;
      default:
        return "Updates are checked automatically on launch";
    }
  })();

  const action = (() => {
    switch (status.state) {
      case "available":
        return {
          label: `Install ${status.version}`,
          onClick: () => void installUpdate(),
        };
      case "idle":
      case "error":
      case "up-to-date":
        return {
          label: "Check for updates",
          onClick: () => void checkForUpdate(),
        };
      default:
        return undefined;
    }
  })();

  return (
    <>
      <StatusRow
        ok={status.state !== "error"}
        label="Updates"
        detail={detail}
        action={
          action && {
            ...action,
            loading: status.state === "checking",
          }
        }
      />
      {status.state === "available" && status.notes && (
        <div className="border-border/60 border-t px-4 py-3 pl-14">
          <p className="line-clamp-4 whitespace-pre-wrap text-muted-foreground text-xs leading-relaxed">
            {status.notes}
          </p>
        </div>
      )}
    </>
  );
}
