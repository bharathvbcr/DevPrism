import { ThemeProvider, useTheme } from "next-themes";
import { ErrorBoundary } from "react-error-boundary";
import { Toaster } from "@/components/ui/sonner";
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useAppVersion } from "@/hooks/use-app-version";
import { useUpdater } from "@/hooks/use-updater";
import { toast } from "sonner";

import {
  flushPendingEditorEdits,
  useDocumentStore,
} from "@/stores/document-store";
import { ConflictResolutionModal } from "@/components/workspace/conflict-resolution-modal";
import { UnsavedChangesDialog } from "@/components/workspace/unsaved-changes-dialog";
import {
  claudeCodeSessionListEnabled,
  useClaudeChatStore,
} from "@/stores/claude-chat-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
  showWorkspaceInfo,
  useWorkspaceBannerStore,
} from "@/stores/workspace-banner-store";
import { useProjectStore } from "@/stores/project-store";
import { ProjectPicker } from "@/components/project-picker";
import { SettingsDialog } from "@/components/settings-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useSpacesStore } from "@/stores/spaces-store";
import { BrowserPreviewBanner } from "@/components/browser-preview-banner";
import { displayProjectPathLabel } from "@/lib/browser-project/fsa-persistence";
import { isTauri } from "@/lib/runtime/is-tauri";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { ErrorFallback } from "@/components/error-fallback";
import { ScopedErrorBoundary } from "@/components/scoped-error-boundary";
import { createLogger } from "@/lib/debug/logger";
import { EnvironmentOnboarding } from "@/components/environment-onboarding";
import {
  syncPersonalizationEnabled,
  scheduleIdentityProfileSync,
} from "@/lib/personalization";
import { watchSemanticLayerConfigSync } from "@/lib/semantic-layer-bridge";
import { shouldAllowNativeContextMenu } from "@/lib/dom-event-scope";
import { usePersonalizationStore } from "@/stores/personalization-store";
import { useCareerStore } from "@/stores/career-store";
import { Skeleton } from "@/components/ui/skeleton";
import { OllamaPullBanner } from "@/components/ollama-pull-banner";

const log = createLogger("app");

const LazyDebugPage = lazy(() =>
  import("@/components/debug/debug-page").then((m) => ({
    default: m.DebugPage,
  })),
);

// Deferred so the whole editor/workspace bundle (CodeMirror, PDF, templates)
// is not pulled into the initial ProjectPicker paint.
const WorkspaceLayout = lazy(() =>
  import("@/components/workspace/workspace-layout").then((m) => ({
    default: m.WorkspaceLayout,
  })),
);

const CareerView = lazy(() =>
  import("@/components/career/career-view").then((m) => ({
    default: m.CareerView,
  })),
);

// PDF/mupdf-heavy dialog that is mounted at the root but rarely opened.
const TrackChangesPdfDialog = lazy(() =>
  import("@/components/workspace/track-changes-pdf-dialog").then((m) => ({
    default: m.TrackChangesPdfDialog,
  })),
);

interface ClaudeSessionInfo {
  session_id: string;
  title: string;
  last_modified: number;
}

function NativeWindowThemeBridge() {
  const { resolvedTheme, theme } = useTheme();

  useEffect(() => {
    const syncNativeTheme = () => {
      const isDark =
        document.documentElement.classList.contains("dark") ||
        resolvedTheme === "dark";
      const nativeTheme = isDark ? "dark" : "light";

      document.documentElement.style.colorScheme = nativeTheme;
      if (!isTauri()) return;

      invoke("set_native_window_theme", { theme: nativeTheme })
        .catch((err) => {
          log.warn("Failed to sync native window theme via Rust command", {
            error: String(err),
          });
          return getCurrentWindow().setTheme(nativeTheme);
        })
        .catch((err) => {
          log.warn("Failed to sync native window theme via JS API", {
            error: String(err),
          });
        });
    };

    syncNativeTheme();

    const observer = new MutationObserver(syncNativeTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    const systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    systemThemeQuery.addEventListener("change", syncNativeTheme);

    return () => {
      observer.disconnect();
      systemThemeQuery.removeEventListener("change", syncNativeTheme);
    };
  }, [resolvedTheme, theme]);

  return null;
}

/** Desktop-only: notify when a Tauri updater release is available. */
function UpdateNotifier() {
  const { status, installUpdate } = useUpdater();
  const notifiedVersion = useRef<string | null>(null);

  useEffect(() => {
    if (status.state !== "available") return;
    if (notifiedVersion.current === status.version) return;
    notifiedVersion.current = status.version;
    toast(`Update ${status.version} available`, {
      description: status.notes?.slice(0, 140) || "A new version is ready.",
      action: {
        label: "Install",
        onClick: () => {
          void installUpdate();
        },
      },
      duration: 20_000,
    });
  }, [status, installUpdate]);

  return null;
}

/** Root-level Settings modal overlay rendered above Workspace, Career, or Picker. */
function SettingsModal() {
  const open = useSpacesStore((s) => s.settingsModalOpen);
  const section = useSpacesStore((s) => s.settingsModalSection);
  const closeSettingsModal = useSpacesStore((s) => s.closeSettingsModal);
  const appVersion = useAppVersion();

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeSettingsModal();
      }}
    >
      <DialogContent
        className="top-[calc(50%+var(--titlebar-height)/2)] flex max-h-[calc(100vh-var(--titlebar-height)-2rem)] w-[calc(100%-2rem)] max-w-5xl flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
          }
        }}
      >
        <DialogHeader className="shrink-0 border-border/60 border-b px-5 py-4 text-left sm:px-6">
          <DialogTitle className="text-base">Settings</DialogTitle>
          <DialogDescription className="sr-only">
            Configure DevPrism provider, environment, AI, editor, appearance,
            and compilation preferences.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SettingsDialog
            open={open}
            appVersion={appVersion}
            variant="modal"
            initialSection={section}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function WorkspaceWithClaude() {
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const initialized = useDocumentStore((s) => s.initialized);
  const autoResumedProjectRef = useRef<string | null>(null);
  const chatProjectRef = useRef<string | null>(null);

  // Update window title
  useEffect(() => {
    if (!projectRoot) return;
    const recent = useProjectStore
      .getState()
      .recentProjects.find((p) => p.path === projectRoot);
    const label = displayProjectPathLabel(projectRoot, recent?.name);
    if (isTauri()) {
      void getCurrentWindow().setTitle(`${label} - DevPrism`);
    } else {
      document.title = `${label} - DevPrism`;
    }
  }, [projectRoot]);

  useEffect(() => {
    if (chatProjectRef.current === projectRoot) return;
    chatProjectRef.current = projectRoot;
    useClaudeChatStore.getState().resetForProject(projectRoot ?? null);
    useWorkspaceBannerStore.getState().clearAll();
  }, [projectRoot]);

  useEffect(() => {
    if (!initialized || !projectRoot || isTauri()) return;
    showWorkspaceInfo(
      "Preview mode",
      "Editing works in the browser, but PDF compile and native AI require the desktop app.",
      { dedupeKey: "browser-preview-workspace" },
    );
  }, [initialized, projectRoot]);

  // Auto-setup Python venv when project opens
  useEffect(() => {
    if (!initialized || !projectRoot) return;
    const uvStore = useUvSetupStore.getState();
    uvStore
      .checkStatus()
      .then(() => {
        const { status } = useUvSetupStore.getState();
        if (status === "ready") {
          return uvStore.setupVenv(projectRoot);
        }
      })
      .catch((err) => {
        log.error("Failed to setup Python venv", { error: String(err) });
      });
  }, [initialized, projectRoot]);

  // Open the most recent chat when entering a project.
  useEffect(() => {
    if (!projectRoot) {
      autoResumedProjectRef.current = null;
      return;
    }
    if (!initialized) return;
    if (autoResumedProjectRef.current === projectRoot) return;

    const chatState = useClaudeChatStore.getState();
    if (chatState.pendingInitialPrompt) return;

    autoResumedProjectRef.current = projectRoot;
    const backend = useSettingsStore.getState().agentBackend;
    const credentialId =
      useClaudeChatStore.getState().selectedProviderCredentialId;
    if (!claudeCodeSessionListEnabled(backend, credentialId)) {
      return;
    }
    let cancelled = false;

    invoke<ClaudeSessionInfo[]>("list_claude_sessions", {
      projectPath: projectRoot,
      generateTitles: false,
    })
      .then((sessions) => {
        if (cancelled) return;
        const latest = sessions
          .slice()
          .sort((a, b) => b.last_modified - a.last_modified)[0];

        const current = useClaudeChatStore.getState();
        if (current.pendingInitialPrompt || current.isStreaming) {
          return;
        }

        if (!latest?.session_id) {
          current.newSession();
          return;
        }

        current.resumeSession(latest.session_id, latest.title).catch((err) => {
          log.warn("Failed to auto-resume latest chat session", {
            sessionId: latest.session_id,
            error: String(err),
          });
        });
      })
      .catch((err) => {
        log.warn("Failed to auto-resume latest chat session", {
          error: String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [initialized, projectRoot]);

  // Consume pending initial prompt from project wizard
  useEffect(() => {
    if (!initialized) return;
    const prompt = useClaudeChatStore.getState().consumePendingInitialPrompt();
    if (prompt) {
      void useClaudeChatStore.getState().sendPrompt(prompt);
    }
  }, [initialized]);

  return (
    <ScopedErrorBoundary
      scope="workspace-route"
      variant="route"
      title="Workspace couldn't load"
      description="Something went wrong while loading this workspace. Your saved files are unaffected."
      resetKeys={[projectRoot]}
      secondaryAction={{
        label: "Back to projects",
        onClick: (reset) => {
          useDocumentStore.getState().closeProject();
          reset();
        },
      }}
    >
      <Suspense fallback={<div className="h-full w-full bg-background" />}>
        <WorkspaceLayout />
      </Suspense>
    </ScopedErrorBoundary>
  );
}

export function App({ onReady }: { onReady?: () => void }) {
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const careerOpen = useCareerStore((s) => s.careerOpen);
  const [showDebug, setShowDebug] = useState(false);
  const debugDialogRef = useRef<HTMLDivElement>(null);

  // Register global keyboard shortcuts (Cmd+S, Cmd+N) at the app level
  useKeyboardShortcuts();

  useEffect(() => {
    const preventNativeContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (shouldAllowNativeContextMenu(event)) return;
      event.preventDefault();
    };

    document.addEventListener("contextmenu", preventNativeContextMenu);
    return () => {
      document.removeEventListener("contextmenu", preventNativeContextMenu);
    };
  }, []);

  useEffect(() => {
    onReady?.();
  }, [onReady]);

  useEffect(() => {
    const enabled = usePersonalizationStore.getState().personalizationEnabled;
    void syncPersonalizationEnabled(enabled);
    scheduleIdentityProfileSync(usePersonalizationStore.getState().profile);
  }, []);

  useEffect(() => watchSemanticLayerConfigSync(), []);

  useEffect(() => {
    if (!projectRoot) {
      if (isTauri()) {
        void getCurrentWindow().setTitle("DevPrism");
      } else {
        document.title = "DevPrism";
      }
    }
  }, [projectRoot]);

  // Listen for debug panel toggle (Ctrl+Shift+D)
  useEffect(() => {
    const handler = () => setShowDebug((prev) => !prev);
    window.addEventListener("toggle-debug-panel", handler);
    return () => window.removeEventListener("toggle-debug-panel", handler);
  }, []);

  // Manage focus placement, Tab trapping, Escape dismissal, and focus restoration for Debug Panel
  useEffect(() => {
    if (!showDebug) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    debugDialogRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setShowDebug(false);
        return;
      }
      if (e.key !== "Tab") return;

      const root = debugDialogRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (el) =>
          el.tabIndex >= 0 &&
          el.getAttribute("aria-hidden") !== "true" &&
          !el.closest("[hidden], [inert]") &&
          getComputedStyle(el).display !== "none" &&
          getComputedStyle(el).visibility !== "hidden",
      );

      if (focusable.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (e.shiftKey) {
        if (active === first || !active || !focusable.includes(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !active || !focusable.includes(active)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [showDebug]);

  // Handle native OS close requests intercepted by Rust `WindowEvent::CloseRequested`.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void listen("window-close-requested", () => {
      flushPendingEditorEdits();
      const state = useDocumentStore.getState();
      const hasUnsavedOrConflicts = state.files.some(
        (f) => f.isDirty || Boolean(f.conflict),
      );
      if (!hasUnsavedOrConflicts) {
        void invoke("confirm_window_close").catch((err) => {
          log.warn("Failed to confirm window close", { error: String(err) });
        });
        return;
      }
      state.setPendingCloseAction("window");
    })
      .then((fn) => {
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch((err) => {
        log.warn("Failed to subscribe to window-close-requested", {
          error: String(err),
        });
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return (
    <ErrorBoundary
      FallbackComponent={ErrorFallback}
      onError={(error, info) => {
        log.error("Unhandled root render error", {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
          componentStack: info.componentStack ?? undefined,
        });
      }}
    >
      <ThemeProvider
        attribute="class"
        defaultTheme="system"
        enableSystem
        disableTransitionOnChange
      >
        <TooltipProvider>
          <NativeWindowThemeBridge />
          {isTauri() ? <UpdateNotifier /> : null}
          <div className="flex h-full min-h-0 flex-col">
            <BrowserPreviewBanner />
            <OllamaPullBanner />
            {/* Global macOS titlebar drag region — sits above all content */}
            <div
              data-tauri-drag-region
              className="fixed inset-x-0 top-0 z-[9999] h-[var(--titlebar-height)]"
            />
            <div className="min-h-0 flex-1">
              {careerOpen ? (
                <ScopedErrorBoundary
                  scope="career-route"
                  variant="route"
                  title="Career view couldn't load"
                  description="Something went wrong while opening Career. You can try again or return to your projects."
                  resetKeys={[careerOpen]}
                  secondaryAction={{
                    label: "Back to projects",
                    onClick: (reset) => {
                      useCareerStore.getState().closeCareer();
                      reset();
                    },
                  }}
                >
                  <Suspense
                    fallback={<div className="h-full w-full bg-background" />}
                  >
                    <CareerView />
                  </Suspense>
                </ScopedErrorBoundary>
              ) : projectRoot ? (
                <WorkspaceWithClaude />
              ) : (
                <ProjectPicker />
              )}
            </div>
          </div>
          <EnvironmentOnboarding />
          {showDebug && (
            <div className="fixed inset-0 z-[9998] flex items-end justify-center">
              <div
                aria-hidden="true"
                className="absolute inset-0 bg-scrim/20"
                onClick={() => setShowDebug(false)}
              />
              <div
                ref={debugDialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="debug-panel-title"
                tabIndex={-1}
                className="relative h-[60vh] w-full border-border border-t bg-background shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
              >
                <div className="flex h-8 items-center justify-between border-border border-b bg-muted/50 px-3">
                  <span id="debug-panel-title" className="font-medium text-xs">
                    Debug Panel
                  </span>
                  <button
                    type="button"
                    className="rounded-sm text-muted-foreground text-xs hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    onClick={() => setShowDebug(false)}
                  >
                    Close (Ctrl+Shift+D)
                  </button>
                </div>
                <div className="h-[calc(60vh-2rem)] overflow-auto">
                  <Suspense
                    fallback={
                      <div className="space-y-2 p-4">
                        <Skeleton className="h-4 w-1/3" />
                        <Skeleton className="h-3 w-full" />
                        <Skeleton className="h-3 w-[90%]" />
                      </div>
                    }
                  >
                    <LazyDebugPage />
                  </Suspense>
                </div>
              </div>
            </div>
          )}
          <Toaster />
          <SettingsModal />
          <ConflictResolutionModal />
          <UnsavedChangesDialog />
          <Suspense fallback={null}>
            <TrackChangesPdfDialog />
          </Suspense>
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
