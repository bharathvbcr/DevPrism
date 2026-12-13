import {
  type ErrorInfo,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import { ErrorBoundary, type FallbackProps } from "react-error-boundary";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderOpenIcon,
  RefreshCwIcon,
  SaveIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAppVersion } from "@/hooks/use-app-version";
import { createLogger } from "@/lib/debug/logger";
import { cn } from "@/lib/utils";
import {
  buildDiagnosticReport,
  getDirtyFileCountSafe,
  getSurfaceResilienceStateSafe,
  normalizeError,
  type ResilienceSurfaceId,
  saveAllDirtyFilesSafe,
  type SurfaceResilienceState,
  useResilienceStore,
} from "@/stores/resilience-store";
import { useDocumentStore } from "@/stores/document-store";

const log = createLogger("resilience");

export interface SafeModeAction {
  label: string;
  description?: string;
  onActivate: () => void | Promise<void>;
}

export interface ResilientSurfaceSecondaryAction {
  label: string;
  onClick: (resetErrorBoundary: () => void) => void | Promise<void>;
  variant?: "outline" | "secondary" | "ghost" | "destructive";
}

export interface ResilientSurfaceProps {
  surfaceId: ResilienceSurfaceId;
  title?: string;
  description?: string;
  variant?: "pane" | "route" | "root";
  resetKeys?: unknown[];
  onReset?: () => void;
  primaryActionLabel?: string;
  onPrimaryAction?: (resetErrorBoundary: () => void) => void | Promise<void>;
  safeModeAction?: SafeModeAction;
  secondaryActions?: ResilientSurfaceSecondaryAction[];
  showBackToProjects?: boolean;
  onBackToProjects?: () => void;
  showSaveAndReload?: boolean;
  onReload?: () => void;
  className?: string;
  children: ReactNode;
}

const SURFACE_LABELS: Record<ResilienceSurfaceId, string> = {
  sidebar: "Sidebar",
  editor: "Editor",
  assistant: "AI Assistant",
  preview: "Preview",
  "pdf-viewer": "PDF Viewer",
  "workspace-route": "Workspace",
  "career-route": "Career",
  "debug-route": "Debug Panel",
  "app-root": "Application",
};

interface SurfaceFallbackViewProps extends FallbackProps {
  surfaceId: ResilienceSurfaceId;
  title?: string;
  description?: string;
  variant: "pane" | "route" | "root";
  primaryActionLabel: string;
  onPrimaryAction?: (resetErrorBoundary: () => void) => void | Promise<void>;
  safeModeAction?: SafeModeAction;
  secondaryActions?: ResilientSurfaceSecondaryAction[];
  showBackToProjects?: boolean;
  onBackToProjects?: () => void;
  showSaveAndReload?: boolean;
  onReload?: () => void;
  className?: string;
}

export function useSafeSurfaceState(
  surfaceId: ResilienceSurfaceId,
): SurfaceResilienceState | null {
  const [surfaceState, setSurfaceState] =
    useState<SurfaceResilienceState | null>(() =>
      getSurfaceResilienceStateSafe(surfaceId),
    );

  useEffect(() => {
    setSurfaceState(getSurfaceResilienceStateSafe(surfaceId));
    try {
      return useResilienceStore.subscribe((state) => {
        setSurfaceState(state.surfaces[surfaceId] ?? null);
      });
    } catch {
      return undefined;
    }
  }, [surfaceId]);

  return surfaceState;
}

export function useSafeDirtyFileCount(enabled: boolean): number {
  const [dirtyCount, setDirtyCount] = useState<number>(() =>
    enabled ? getDirtyFileCountSafe() : 0,
  );

  useEffect(() => {
    if (!enabled) {
      setDirtyCount(0);
      return;
    }
    setDirtyCount(getDirtyFileCountSafe());
    try {
      return useDocumentStore.subscribe(() => {
        setDirtyCount(getDirtyFileCountSafe());
      });
    } catch {
      return undefined;
    }
  }, [enabled]);

  return dirtyCount;
}

export function SurfaceFallbackView({
  error,
  resetErrorBoundary,
  surfaceId,
  title,
  description,
  variant,
  primaryActionLabel,
  onPrimaryAction,
  safeModeAction,
  secondaryActions,
  showBackToProjects,
  onBackToProjects,
  showSaveAndReload,
  onReload,
  className,
}: SurfaceFallbackViewProps) {
  const appVersion = useAppVersion();
  const surfaceState = useSafeSurfaceState(surfaceId);
  const dirtyFileCount = useSafeDirtyFileCount(Boolean(showSaveAndReload));

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [savingAndReloading, setSavingAndReloading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const normalized = normalizeError(error);
  const surfaceLabel = SURFACE_LABELS[surfaceId] ?? surfaceId;
  const inCrashLoop = Boolean(surfaceState?.inCrashLoop);
  const activeIncident = surfaceState?.activeIncident ?? null;
  const showSafeMode = inCrashLoop && Boolean(safeModeAction);

  const triggerReload = useCallback(() => {
    if (onReload) {
      onReload();
      return;
    }
    window.location.reload();
  }, [onReload]);

  const handlePrimaryClick = useCallback(() => {
    if (onPrimaryAction) {
      const result = onPrimaryAction(resetErrorBoundary);
      if (result && typeof result.then === "function") {
        void result;
      }
      return;
    }
    resetErrorBoundary();
  }, [onPrimaryAction, resetErrorBoundary]);

  const handleSafeModeClick = useCallback(() => {
    if (!safeModeAction) return;
    try {
      useResilienceStore.getState().activateSafeMode(surfaceId);
    } catch {
      // Degrade safely if resilience store throws
    }
    try {
      const result = safeModeAction.onActivate();
      if (result && typeof result.then === "function") {
        void result
          .catch((err) => {
            log.error("Safe mode action failed", {
              surfaceId,
              error: normalizeError(err).message,
            });
          })
          .finally(() => {
            resetErrorBoundary();
          });
        return;
      }
    } catch (err) {
      log.error("Safe mode action failed", {
        surfaceId,
        error: normalizeError(err).message,
      });
    }
    resetErrorBoundary();
  }, [safeModeAction, surfaceId, resetErrorBoundary]);

  const handleSaveAllAndReload = useCallback(async () => {
    setSavingAndReloading(true);
    setSaveError(null);
    const result = await saveAllDirtyFilesSafe();
    setSavingAndReloading(false);
    if (!result.ok) {
      setSaveError(
        result.error || "Could not save all unsaved files before reloading.",
      );
      return;
    }
    triggerReload();
  }, [triggerReload]);

  const handleBackToProjects = useCallback(() => {
    try {
      useResilienceStore.getState().resolveSurface(surfaceId, {
        recoveryAction: "back-to-projects",
        resetCrashWindow: true,
      });
    } catch {
      // ignore store failure
    }
    onBackToProjects?.();
    resetErrorBoundary();
  }, [onBackToProjects, resetErrorBoundary, surfaceId]);

  const handleCopyDiagnostics = useCallback(async () => {
    const report = buildDiagnosticReport({
      surfaceId,
      error,
      appVersion,
      incident: activeIncident,
    });
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      // Clipboard unavailable in restricted context
    }
  }, [activeIncident, appVersion, error, surfaceId]);

  const heading =
    title ??
    (showSafeMode
      ? `${surfaceLabel} keeps crashing`
      : variant === "root"
        ? "Something went wrong"
        : `${surfaceLabel} ran into a problem`);

  const summary =
    description ??
    (showSafeMode
      ? `${surfaceLabel} crashed repeatedly. Use safe-mode recovery below to keep working without losing your session.`
      : variant === "pane"
        ? `The ${surfaceLabel.toLowerCase()} pane hit an unexpected error. The rest of your workspace is unaffected.`
        : "An unexpected error interrupted this view. You can try again, return to projects, or reload safely.");

  const containerClasses =
    variant === "root"
      ? "flex h-screen w-screen items-center justify-center bg-background p-6"
      : variant === "route"
        ? "flex h-full min-h-[240px] w-full items-center justify-center bg-background p-6"
        : "flex h-full min-h-[160px] w-full items-center justify-center bg-muted/30 p-4";

  const cardClasses =
    variant === "pane"
      ? "w-full max-w-md space-y-3 rounded-lg border border-border bg-background p-4 shadow-sm"
      : "w-full max-w-xl space-y-4 rounded-lg border border-border bg-background p-6 shadow-sm";

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-resilient-fallback={surfaceId}
      className={cn(containerClasses, className)}
    >
      <div className={cardClasses}>
        <div className="flex items-start gap-3">
          <div className="mt-0.5 shrink-0 rounded-md bg-destructive/10 p-2 text-destructive-tint-foreground">
            {showSafeMode ? (
              <ShieldAlertIcon className="size-4" aria-hidden="true" />
            ) : (
              <AlertTriangleIcon className="size-4" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <h2
              className={cn(
                "font-semibold text-foreground tracking-tight",
                variant === "pane" ? "text-sm" : "text-lg",
              )}
            >
              {heading}
            </h2>
            <p className="text-muted-foreground text-xs leading-relaxed">
              {summary}
            </p>
          </div>
        </div>

        {showSafeMode && safeModeAction?.description && (
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-foreground text-xs">
            <span className="font-medium">Safe-mode recovery:</span>{" "}
            <span className="text-muted-foreground">
              {safeModeAction.description}
            </span>
          </div>
        )}

        {showSaveAndReload && dirtyFileCount > 0 && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs">
            <p className="font-medium text-foreground">
              You have {dirtyFileCount} unsaved{" "}
              {dirtyFileCount === 1 ? "file" : "files"}.
            </p>
            <p className="mt-0.5 text-muted-foreground">
              Save your changes before reloading so nothing is lost.
            </p>
          </div>
        )}

        {saveError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive-tint-foreground text-xs">
            <p className="font-medium">Failed to save all files</p>
            <p className="mt-0.5 text-muted-foreground">{saveError}</p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {showSafeMode && safeModeAction && (
            <Button
              type="button"
              size={variant === "pane" ? "sm" : "default"}
              onClick={() => void handleSafeModeClick()}
            >
              <ShieldAlertIcon className="size-3.5" aria-hidden="true" />
              {safeModeAction.label}
            </Button>
          )}

          <Button
            type="button"
            variant={showSafeMode ? "outline" : "default"}
            size={variant === "pane" ? "sm" : "default"}
            onClick={() => void handlePrimaryClick()}
          >
            <RefreshCwIcon className="size-3.5" aria-hidden="true" />
            {primaryActionLabel}
          </Button>

          {showSaveAndReload && dirtyFileCount > 0 && (
            <Button
              type="button"
              variant="secondary"
              size={variant === "pane" ? "sm" : "default"}
              disabled={savingAndReloading}
              onClick={() => void handleSaveAllAndReload()}
            >
              <SaveIcon className="size-3.5" aria-hidden="true" />
              {savingAndReloading ? "Saving..." : "Save all and reload"}
            </Button>
          )}

          {showBackToProjects && onBackToProjects && (
            <Button
              type="button"
              variant="outline"
              size={variant === "pane" ? "sm" : "default"}
              onClick={handleBackToProjects}
            >
              <FolderOpenIcon className="size-3.5" aria-hidden="true" />
              Back to projects
            </Button>
          )}

          {showSaveAndReload && (
            <Button
              type="button"
              variant="outline"
              size={variant === "pane" ? "sm" : "default"}
              onClick={triggerReload}
            >
              {saveError ? "Reload anyway" : "Reload"}
            </Button>
          )}

          {secondaryActions?.map((action) => (
            <Button
              key={action.label}
              type="button"
              variant={action.variant ?? "outline"}
              size={variant === "pane" ? "sm" : "default"}
              onClick={() => void action.onClick(resetErrorBoundary)}
            >
              {action.label}
            </Button>
          ))}
        </div>

        <div className="border-border border-t pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded text-muted-foreground text-xs hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {detailsOpen ? (
                <ChevronDownIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronRightIcon className="size-3.5" aria-hidden="true" />
              )}
              Technical details
            </button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs"
              onClick={() => void handleCopyDiagnostics()}
            >
              {copied ? (
                <CheckIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <CopyIcon className="size-3.5" aria-hidden="true" />
              )}
              {copied ? "Copied" : "Copy diagnostic report"}
            </Button>
          </div>

          {detailsOpen && (
            <div className="mt-2 space-y-1.5 rounded-md border border-border bg-muted/50 p-3 font-mono text-[11px]">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                <span>Surface: {surfaceId}</span>
                {activeIncident && (
                  <span>
                    Time: {new Date(activeIncident.timestamp).toISOString()}
                  </span>
                )}
              </div>
              <p className="break-words font-semibold text-foreground">
                {normalized.name}: {normalized.message}
              </p>
              {normalized.stack && (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">
                  {normalized.stack}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function ResilientSurface({
  surfaceId,
  title,
  description,
  variant = "pane",
  resetKeys,
  onReset,
  primaryActionLabel = "Try again",
  onPrimaryAction,
  safeModeAction,
  secondaryActions,
  showBackToProjects,
  onBackToProjects,
  showSaveAndReload,
  onReload,
  className,
  children,
}: ResilientSurfaceProps) {
  const handleError = useCallback(
    (error: unknown, info: ErrorInfo) => {
      try {
        const incident = useResilienceStore
          .getState()
          .recordCrash(surfaceId, error, {
            componentStack: info?.componentStack ?? undefined,
          });
        log.error("Surface render error", {
          surfaceId,
          incidentId: incident.id,
          message: incident.message,
          crashCountInWindow: incident.crashCountInWindow,
          crashLoopDetected: incident.crashLoopDetected,
        });
      } catch {
        // Never allow logging/store failure inside error boundary handler to crash
      }
    },
    [surfaceId],
  );

  const handleReset = useCallback(
    (details: { reason: string }) => {
      try {
        useResilienceStore.getState().resolveSurface(surfaceId, {
          recoveryAction: details.reason,
        });
      } catch {
        // Never allow store failure on reset to crash
      }
      onReset?.();
    },
    [onReset, surfaceId],
  );

  return (
    <ErrorBoundary
      resetKeys={resetKeys}
      onError={handleError}
      onReset={handleReset}
      fallbackRender={(fallbackProps) => (
        <SurfaceFallbackView
          {...fallbackProps}
          surfaceId={surfaceId}
          title={title}
          description={description}
          variant={variant}
          primaryActionLabel={primaryActionLabel}
          onPrimaryAction={onPrimaryAction}
          safeModeAction={safeModeAction}
          secondaryActions={secondaryActions}
          showBackToProjects={showBackToProjects}
          onBackToProjects={onBackToProjects}
          showSaveAndReload={showSaveAndReload}
          onReload={onReload}
          className={className}
        />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
