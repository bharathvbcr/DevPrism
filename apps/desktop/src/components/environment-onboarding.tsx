import {
  type ComponentType,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as shellOpen } from "@tauri-apps/plugin-shell";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  DownloadIcon,
  FileTextIcon,
  FlaskConicalIcon,
  FolderPlusIcon,
  GitBranchIcon,
  KeyRoundIcon,
  Loader2Icon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DevPrismLogo } from "@/components/devprism-logo";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ClaudeSetup } from "@/components/claude-setup";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import {
  isClaudeCodeBackend,
  isCursorCliBackend,
  isNativeApiBackend,
  isNativeGroqBackend,
  isNativeOllamaBackend,
  type AgentBackend,
} from "@/lib/agent-backend";
import { useSettingsStore } from "@/stores/settings-store";
import {
  isOnboardingRepromptDue,
  useSetupFlowStore,
} from "@/stores/setup-flow-store";
import { createLogger } from "@/lib/debug/logger";
import { dispatchOpenProjectWizard } from "@/lib/home-flow-events";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  checkSkillsInstalled,
  parseSkillCommandError,
} from "@/lib/tauri/skills";
import type { TectonicBundleStatus } from "@/lib/tectonic-bundle";
import { cn } from "@/lib/utils";

const log = createLogger("environment-onboarding");

type SetupItemState = "ready" | "loading" | "blocked" | "optional" | "error";

function optionalAgentDetail(backend: AgentBackend): string {
  if (isNativeOllamaBackend(backend)) {
    return "Optional when using the native Ollama agent";
  }
  if (isNativeGroqBackend(backend)) {
    return "Optional when using the native Groq agent";
  }
  if (isNativeApiBackend(backend)) {
    return "Optional when using the Native API agent";
  }
  if (isCursorCliBackend(backend)) {
    return "Optional when using Cursor CLI";
  }
  return "Optional for this agent backend";
}

interface SkillsStatus {
  installed: boolean;
  skill_count: number;
  location: string;
}

export function EnvironmentOnboarding() {
  const [initialCheckComplete, setInitialCheckComplete] = useState(false);
  const keepOpenDuringCheckRef = useRef(false);
  const [hasOpenedForSetup, setHasOpenedForSetup] = useState(false);
  const [completedDismissed, setCompletedDismissed] = useState(false);
  const focusReturnRef = useRef<HTMLElement | null>(null);
  const wizardActive = useSetupFlowStore((s) => s.wizardActive);
  const onboardingDeferred = useSetupFlowStore((s) => s.onboardingDeferred);
  const onboardingComplete = useSetupFlowStore((s) => s.onboardingComplete);
  const deferOnboarding = useSetupFlowStore((s) => s.deferOnboarding);
  const completeOnboarding = useSetupFlowStore((s) => s.completeOnboarding);
  const hydrateSetupFlow = useSetupFlowStore((s) => s.hydrateFromSession);
  const [providerDialogOpen, setProviderDialogOpen] = useState(false);
  const [skillsStatus, setSkillsStatus] = useState<SkillsStatus | null>(null);
  const [skillsChecking, setSkillsChecking] = useState(true);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [skillsDialogOpen, setSkillsDialogOpen] = useState(false);
  const [SkillsOnboardingComponent, setSkillsOnboardingComponent] =
    useState<ComponentType<{ onClose: () => void }> | null>(null);
  const [optionalDrawerToggled, setOptionalDrawerToggled] = useState<
    boolean | null
  >(null);
  const optionalPanelId = useId();

  const claudeStatus = useClaudeSetupStore((s) => s.status);
  const claudeVersion = useClaudeSetupStore((s) => s.version);
  const claudeError = useClaudeSetupStore((s) => s.error);
  const isClaudeInstalling = useClaudeSetupStore((s) => s.isInstalling);
  const providerKind = useClaudeSetupStore((s) => s.providerKind);
  const claudeProviderConfigured = useClaudeSetupStore(
    (s) => s.claudeProviderConfigured,
  );
  const openAiCredentials = useClaudeSetupStore((s) => s.openAiCredentials);
  const checkClaudeStatus = useClaudeSetupStore((s) => s.checkStatus);
  const installClaude = useClaudeSetupStore((s) => s.install);

  const uvStatus = useUvSetupStore((s) => s.status);
  const uvVersion = useUvSetupStore((s) => s.version);
  const uvError = useUvSetupStore((s) => s.error);
  const isUvInstalling = useUvSetupStore((s) => s.isInstalling);
  const checkUvStatus = useUvSetupStore((s) => s.checkStatus);
  const installUv = useUvSetupStore((s) => s.install);
  const finishUvInstall = useUvSetupStore((s) => s._finishInstall);
  const agentBackend = useSettingsStore((s) => s.agentBackend);
  const claudeOptional = !isClaudeCodeBackend(agentBackend);

  // TeX bundle pre-flight: the bundle downloads on first use, so a fully
  // offline machine would otherwise discover that only at first compile.
  const [bundleStatus, setBundleStatus] = useState<TectonicBundleStatus | null>(
    null,
  );
  const [bundleChecking, setBundleChecking] = useState(true);

  const checkBundle = useCallback(async () => {
    if (!isTauri()) {
      setBundleStatus(null);
      setBundleChecking(false);
      return;
    }
    setBundleChecking(true);
    try {
      const status = await invoke<TectonicBundleStatus>(
        "check_tectonic_bundle",
      );
      setBundleStatus(status);
    } catch {
      setBundleStatus(null);
    } finally {
      setBundleChecking(false);
    }
  }, []);

  const checkSkillsStatus = useCallback(async () => {
    if (!isTauri()) {
      setSkillsStatus(null);
      setSkillsError(null);
      setSkillsChecking(false);
      return;
    }
    setSkillsChecking(true);
    setSkillsError(null);
    try {
      const status = await checkSkillsInstalled(null);
      setSkillsStatus(status);
    } catch (err) {
      const parsed = parseSkillCommandError(
        err,
        "Couldn't check skills — click Check to retry",
      );
      log.error("Failed to check skills status", {
        code: parsed.code,
        error: parsed.user_message,
        ...(parsed.technical_detail
          ? { technical_detail: parsed.technical_detail }
          : {}),
      });
      setSkillsStatus(null);
      setSkillsError("Couldn't check skills — click Check to retry");
    } finally {
      setSkillsChecking(false);
    }
  }, []);

  useEffect(() => {
    hydrateSetupFlow();
  }, [hydrateSetupFlow]);

  useEffect(() => {
    void checkBundle();
  }, [checkBundle]);

  useEffect(() => {
    let cancelled = false;

    Promise.allSettled([
      checkClaudeStatus(),
      checkUvStatus(),
      checkSkillsStatus(),
    ]).finally(() => {
      if (!cancelled) {
        setInitialCheckComplete(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [checkClaudeStatus, checkSkillsStatus, checkUvStatus]);

  useEffect(() => {
    if (!isTauri()) return;
    const unlisten = listen<boolean>("uv-install-complete", (event) => {
      finishUvInstall(event.payload);
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [finishUvInstall]);

  const isClaudeInstalled =
    claudeStatus === "ready" || claudeStatus === "not-authenticated";
  const isClaudeReady = claudeStatus === "ready";
  const isUvReady = uvStatus === "ready";
  const isSkillsReady = !!skillsStatus?.installed;
  const isBundleReady = bundleStatus?.ready ?? false;
  const claudeNeedsAttention = claudeOptional
    ? false
    : isClaudeInstalling || (claudeStatus !== "checking" && !isClaudeReady);
  const uvNeedsAttention =
    isUvInstalling || (uvStatus !== "checking" && !isUvReady);
  const skillsNeedsAttention = !skillsChecking && !!skillsError;
  const needsAttention =
    claudeNeedsAttention ||
    uvNeedsAttention ||
    skillsNeedsAttention ||
    // Not a blocker — LaTeX still edits fine — but surface it while the
    // dialog is open so it isn't a surprise at first compile.
    (bundleChecking ? false : !isBundleReady && !!bundleStatus?.message);
  const isCheckingSetup =
    claudeStatus === "checking" ||
    uvStatus === "checking" ||
    skillsChecking ||
    bundleChecking;

  const desktopRuntime = isTauri();
  const setupSteps = [
    {
      id: "claude",
      ready: isClaudeReady || claudeOptional,
      optional: claudeOptional,
    },
    { id: "uv", ready: isUvReady, optional: false },
    {
      id: "provider",
      ready: isClaudeReady || claudeOptional,
      optional: claudeOptional,
    },
    {
      id: "latex",
      ready: isBundleReady,
      // Editing never blocks on the bundle; only the first compile needs it.
      optional: true,
    },
    {
      id: "skills",
      ready: isSkillsReady,
      optional: true,
    },
  ];
  const requiredStepCount = setupSteps.filter((s) => !s.optional).length;
  const readyRequiredCount = setupSteps.filter(
    (s) => !s.optional && s.ready,
  ).length;

  const setupComplete =
    initialCheckComplete &&
    !needsAttention &&
    !isCheckingSetup &&
    (claudeOptional ? isUvReady : readyRequiredCount >= requiredStepCount);
  const shouldShow =
    initialCheckComplete &&
    !wizardActive &&
    !onboardingComplete &&
    !completedDismissed &&
    // "Set up later" is durable, but after the re-prompt window we ask again.
    (!onboardingDeferred || isOnboardingRepromptDue()) &&
    (needsAttention ||
      (isCheckingSetup && keepOpenDuringCheckRef.current) ||
      hasOpenedForSetup);

  // Save focus when the onboarding dialog opens (restore via onCloseAutoFocus).
  useEffect(() => {
    if (!shouldShow) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && el !== document.body) focusReturnRef.current = el;
  }, [shouldShow]);

  useEffect(() => {
    if (needsAttention) {
      keepOpenDuringCheckRef.current = true;
      setHasOpenedForSetup(true);
      setCompletedDismissed(false);
      return;
    }

    if (!isCheckingSetup) {
      keepOpenDuringCheckRef.current = false;
    }
  }, [isCheckingSetup, needsAttention]);

  const handleDone = () => {
    if (!setupComplete) return;
    keepOpenDuringCheckRef.current = false;
    setHasOpenedForSetup(false);
    setCompletedDismissed(true);
    completeOnboarding();
  };

  const handleDefer = () => {
    keepOpenDuringCheckRef.current = false;
    deferOnboarding();
  };

  const handleCreateProject = () => {
    keepOpenDuringCheckRef.current = false;
    setHasOpenedForSetup(false);
    setCompletedDismissed(true);
    deferOnboarding();
    dispatchOpenProjectWizard("template", { fromOnboarding: true });
  };

  const openSkillsDialog = () => {
    setSkillsDialogOpen(true);
    if (!SkillsOnboardingComponent) {
      import(
        "@/components/scientific-skills/scientific-skills-onboarding"
      ).then((mod) =>
        setSkillsOnboardingComponent(() => mod.ScientificSkillsOnboarding),
      );
    }
  };

  const providerDetail = useMemo(() => {
    if (!isClaudeInstalled) {
      return "Install Claude Code before adding a cloud provider";
    }
    if (!isClaudeReady) {
      return "Add an API key or sign in";
    }
    const openAiProviderCount = Math.max(
      openAiCredentials.length,
      providerKind === "openai-compatible" ? 1 : 0,
    );
    const includesClaudeProvider =
      claudeProviderConfigured || providerKind === "claude-code";
    const count = openAiProviderCount + (includesClaudeProvider ? 1 : 0);
    return `${count} provider${count === 1 ? "" : "s"} configured`;
  }, [
    claudeProviderConfigured,
    isClaudeInstalled,
    isClaudeReady,
    openAiCredentials.length,
    providerKind,
  ]);

  const setupItems: Array<SetupItemProps & { id: string; optional: boolean }> =
    [
      {
        id: "claude",
        optional: claudeOptional,
        state:
          isClaudeInstalling || claudeStatus === "checking"
            ? "loading"
            : isClaudeInstalled
              ? "ready"
              : claudeOptional
                ? "optional"
                : claudeStatus === "error"
                  ? "error"
                  : "blocked",
        icon: TerminalIcon,
        title: "Claude Code",
        detail: isClaudeInstalling
          ? "Installing..."
          : claudeStatus === "checking"
            ? "Checking..."
            : isClaudeInstalled
              ? claudeVersion
                ? `Installed ${claudeVersion}`
                : "Installed"
              : claudeOptional
                ? optionalAgentDetail(agentBackend)
                : claudeStatus === "missing-git"
                  ? "Git for Windows is required first"
                  : claudeStatus === "not-installed"
                    ? "Required for cloud AI writing"
                    : claudeStatus === "error"
                      ? claudeError || "Installation needs attention"
                      : "Installed",
        action:
          claudeStatus === "missing-git"
            ? {
                label: "Git",
                icon: GitBranchIcon,
                onClick: () => {
                  shellOpen("https://git-scm.com/downloads/win");
                },
              }
            : claudeStatus === "not-installed" || claudeStatus === "error"
              ? {
                  label: isClaudeInstalling ? "Installing" : "Install",
                  icon: isClaudeInstalling ? Loader2Icon : DownloadIcon,
                  loading: isClaudeInstalling,
                  onClick: installClaude,
                }
              : {
                  label: "Check",
                  icon: RefreshCwIcon,
                  onClick: checkClaudeStatus,
                },
      },
      {
        id: "uv",
        optional: false,
        state:
          isUvInstalling || uvStatus === "checking"
            ? "loading"
            : isUvReady
              ? "ready"
              : uvStatus === "error"
                ? desktopRuntime
                  ? "error"
                  : "blocked"
                : "blocked",
        icon: TerminalIcon,
        title: "Python (uv)",
        detail: isUvInstalling
          ? "Installing..."
          : uvStatus === "checking"
            ? "Checking..."
            : uvStatus === "not-installed"
              ? "Required for Python workflows"
              : uvStatus === "error"
                ? uvError || "Installation needs attention"
                : uvVersion || "Installed",
        action:
          uvStatus === "not-installed" || uvStatus === "error"
            ? {
                label: isUvInstalling ? "Installing" : "Install",
                icon: isUvInstalling ? Loader2Icon : DownloadIcon,
                loading: isUvInstalling,
                onClick: installUv,
              }
            : {
                label: "Check",
                icon: RefreshCwIcon,
                onClick: checkUvStatus,
              },
      },
      {
        id: "provider",
        optional: claudeOptional,
        state:
          claudeStatus === "checking"
            ? "loading"
            : isClaudeReady
              ? "ready"
              : claudeOptional
                ? "optional"
                : claudeStatus === "error"
                  ? "error"
                  : "blocked",
        icon: KeyRoundIcon,
        title: "AI Provider",
        detail: providerDetail,
        action: isClaudeInstalled
          ? {
              label: isClaudeReady ? "Manage" : "Configure",
              icon: KeyRoundIcon,
              onClick: () => setProviderDialogOpen(true),
            }
          : {
              label: "Requires Claude",
              icon: KeyRoundIcon,
              disabled: true,
            },
      },
      {
        id: "latex",
        optional: true,
        state: bundleChecking
          ? "loading"
          : isBundleReady
            ? "ready"
            : "optional",
        icon: FileTextIcon,
        title: "LaTeX engine",
        detail: bundleChecking
          ? "Checking..."
          : isBundleReady
            ? bundleStatus?.cached
              ? "Ready (works offline)"
              : "Ready — one-time download complete"
            : !desktopRuntime
              ? "Not checked in browser preview — check in the desktop app"
              : (bundleStatus?.message ??
                "Couldn't check the TeX bundle — click Check to retry"),
        action: isBundleReady
          ? undefined
          : {
              label: "Check",
              icon: RefreshCwIcon,
              onClick: checkBundle,
            },
      },
      {
        id: "skills",
        optional: true,
        state: skillsChecking
          ? "loading"
          : isSkillsReady
            ? "ready"
            : "optional",
        icon: FlaskConicalIcon,
        title: "Scientific Skills",
        detail: skillsChecking
          ? "Checking..."
          : skillsError
            ? skillsError
            : isSkillsReady
              ? `${skillsStatus?.skill_count ?? 0} skills installed`
              : "Optional — enhances scientific workflows",
        action: skillsError
          ? {
              label: "Check",
              icon: RefreshCwIcon,
              onClick: checkSkillsStatus,
            }
          : {
              label: isSkillsReady ? "Manage" : "Install",
              icon: isSkillsReady ? FlaskConicalIcon : DownloadIcon,
              onClick: openSkillsDialog,
              disabled: skillsChecking,
            },
      },
    ];

  const requiredItems = setupItems.filter((item) => !item.optional);
  const optionalItems = setupItems.filter((item) => item.optional);
  const hasRequiredAttention = readyRequiredCount < requiredStepCount;
  const isOptionalExpanded = optionalDrawerToggled ?? !hasRequiredAttention;
  const optionalSummary = optionalItems.map((item) => item.title).join(", ");
  const progressPercent =
    requiredStepCount > 0
      ? Math.round((readyRequiredCount / requiredStepCount) * 100)
      : 100;

  return (
    <>
      <Dialog
        open={shouldShow}
        onOpenChange={(open) => {
          if (open) return;
          if (setupComplete) handleDone();
          else handleDefer();
        }}
      >
        <DialogContent
          className="flex max-h-[85vh] w-[min(34rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden rounded-2xl border-border/70 p-0 shadow-xl sm:max-w-none"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const el = focusReturnRef.current;
            focusReturnRef.current = null;
            if (el?.isConnected) el.focus({ preventScroll: true });
          }}
        >
          <div className="flex shrink-0 flex-col items-center px-6 pt-4 pb-2.5 text-center">
            <DevPrismLogo
              withWordmark
              className="flex-col gap-1.5"
              imageClassName="size-9 object-contain"
              wordmarkClassName="font-semibold text-base"
            />
            <DialogHeader className="mt-1 items-center gap-0.5 text-center sm:text-center">
              <DialogTitle className="sr-only">DevPrism</DialogTitle>
              <DialogDescription className="max-w-md text-center text-xs leading-snug">
                {claudeOptional
                  ? "Configure Python and optional cloud tools — or create a project to start writing right away."
                  : "Set up local tools and your model provider — or create a project and finish setup later from Settings."}
              </DialogDescription>
            </DialogHeader>
            {!setupComplete && (
              <div className="mt-2.5 w-full space-y-1 text-left">
                <div className="flex items-center justify-between text-muted-foreground text-xs">
                  <span>
                    {readyRequiredCount} of {requiredStepCount} required ready
                  </span>
                  <span>{progressPercent}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-500"
                    style={{
                      width: `${progressPercent}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3">
            <section aria-label="Required" className="space-y-1.5">
              <h3 className="px-0.5 font-semibold text-[11px] text-muted-foreground uppercase tracking-wider">
                Required
              </h3>
              <div className="space-y-2">
                {requiredItems.map(({ id, ...item }) => (
                  <SetupItem key={id} {...item} />
                ))}
              </div>
            </section>

            {optionalItems.length > 0 && (
              <section aria-label="Optional tools" className="space-y-1.5">
                <button
                  type="button"
                  aria-expanded={isOptionalExpanded}
                  aria-controls={optionalPanelId}
                  onClick={() => setOptionalDrawerToggled(!isOptionalExpanded)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/30 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground text-sm">
                      Optional tools ({optionalItems.length})
                    </div>
                    <p className="mt-0.5 break-words text-muted-foreground text-xs leading-snug">
                      {optionalSummary} — configure anytime
                    </p>
                  </div>
                  <ChevronDownIcon
                    className={cn(
                      "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
                      isOptionalExpanded && "rotate-180",
                    )}
                    aria-hidden="true"
                  />
                </button>
                {isOptionalExpanded && (
                  <div id={optionalPanelId} className="space-y-1.5 pt-0.5">
                    {optionalItems.map(({ id, ...item }) => (
                      <SetupItem key={id} {...item} />
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>

          <div className="flex shrink-0 flex-col items-center gap-1.5 border-border/50 border-t px-6 pt-2.5 pb-3.5">
            {setupComplete ? (
              <>
                <Button
                  className="h-9 min-w-28 justify-center rounded-full px-6"
                  onClick={handleDone}
                >
                  Done
                </Button>
                <Button
                  variant="outline"
                  className="h-9 min-w-28 justify-center gap-2 rounded-full px-6"
                  onClick={handleCreateProject}
                >
                  <FolderPlusIcon className="size-4" />
                  Create a project
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="default"
                  className="h-9 min-w-28 justify-center gap-2 rounded-full px-6"
                  onClick={handleCreateProject}
                >
                  <FolderPlusIcon className="size-4" />
                  Create a project
                </Button>
                <Button
                  variant="outline"
                  className="h-9 min-w-28 justify-center rounded-full px-6"
                  onClick={handleDefer}
                >
                  Set up later
                </Button>
                <p className="text-muted-foreground text-xs">
                  {claudeOptional
                    ? "You can write and compile without finishing setup."
                    : "Cloud AI features stay limited until setup is finished."}
                </p>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={providerDialogOpen} onOpenChange={setProviderDialogOpen}>
        <DialogContent className="max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden sm:max-w-none">
          <DialogHeader>
            <DialogTitle>Add AI Provider</DialogTitle>
            <DialogDescription>
              Configure Anthropic or another model provider for this project.
            </DialogDescription>
          </DialogHeader>
          <ClaudeSetup
            variant="provider-dialog"
            onCancel={() => setProviderDialogOpen(false)}
            onSaved={() => {
              setProviderDialogOpen(false);
              checkClaudeStatus();
            }}
          />
        </DialogContent>
      </Dialog>

      {skillsDialogOpen && SkillsOnboardingComponent && (
        <SkillsOnboardingComponent
          onClose={() => {
            setSkillsDialogOpen(false);
            checkSkillsStatus();
          }}
        />
      )}
    </>
  );
}

interface SetupItemProps {
  state: SetupItemState;
  optional?: boolean;
  icon: typeof TerminalIcon;
  title: string;
  detail: string;
  action?: {
    label: string;
    icon: typeof TerminalIcon;
    onClick?: () => void;
    loading?: boolean;
    disabled?: boolean;
  };
}

function SetupItem({
  state,
  optional = false,
  icon: Icon,
  title,
  detail,
  action,
}: SetupItemProps) {
  const ActionIcon = action?.icon;
  const isOutlineAction = state === "ready" || state === "optional" || optional;

  return (
    <div
      className={cn(
        "grid w-full max-w-full grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-3 rounded-xl border px-3.5 transition-colors",
        optional
          ? "border-border/50 bg-muted/20 py-2.5 hover:bg-muted/35"
          : "border-border/70 bg-card py-3 shadow-xs hover:bg-muted/30",
      )}
    >
      <div
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg border",
          state === "ready" && "border-success/20 bg-success/10 text-success",
          state === "loading" &&
            "border-border/70 bg-background/80 text-muted-foreground",
          state === "blocked" &&
            "border-border/70 bg-muted/50 text-foreground/80",
          state === "optional" &&
            "border-border/60 bg-background/80 text-muted-foreground",
          state === "error" &&
            "border-destructive/25 bg-destructive/10 text-destructive-tint-foreground",
        )}
      >
        {state === "ready" ? (
          <CheckCircle2Icon className="size-4" />
        ) : state === "loading" ? (
          <Loader2Icon className="size-4 animate-spin" />
        ) : state === "error" ? (
          <AlertCircleIcon className="size-4" />
        ) : (
          <Icon className="size-4" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="font-semibold text-sm leading-snug">{title}</div>
        <p
          className={cn(
            "mt-0.5 break-words text-xs leading-relaxed",
            state === "error" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {detail}
        </p>
      </div>

      {action && (
        <Button
          type="button"
          variant={isOutlineAction ? "outline" : "default"}
          size="sm"
          className="h-8 shrink-0 gap-1.5 rounded-lg px-3 text-xs"
          onClick={action.onClick}
          disabled={action.disabled || action.loading}
        >
          {ActionIcon && (
            <ActionIcon
              className={cn("size-3.5", action.loading && "animate-spin")}
            />
          )}
          {action.label}
        </Button>
      )}
    </div>
  );
}
