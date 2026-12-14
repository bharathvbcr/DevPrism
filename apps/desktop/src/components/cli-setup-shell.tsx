import { useEffect, useRef, type ReactNode } from "react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CircleIcon,
  LoaderIcon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { SetupStatus, StepInfo } from "@/stores/create-cli-setup-store";

export type SetupSurfaceTone = "default" | "error" | "warning";

export function getSetupSurfaceClass(
  isEmbedded: boolean,
  tone: SetupSurfaceTone = "default",
): string {
  return cn(
    "flex w-full flex-col gap-3",
    isEmbedded
      ? "px-4 py-3"
      : tone === "error"
        ? "rounded-xl border border-destructive/30 bg-destructive/5 px-5 py-4"
        : tone === "warning"
          ? "rounded-xl border border-warning/30 bg-warning/5 px-5 py-4"
          : "rounded-xl border border-border bg-muted/30 px-5 py-4",
  );
}

export function SetupStepRow({ step }: { step: StepInfo }) {
  return (
    <div className="flex items-center gap-2.5 py-1">
      {step.status === "complete" && (
        <CheckIcon className="size-3.5 text-success-text" />
      )}
      {step.status === "active" && (
        <LoaderIcon className="size-3.5 animate-spin text-foreground" />
      )}
      {step.status === "pending" && (
        <CircleIcon className="size-3.5 text-muted-foreground" />
      )}
      {step.status === "error" && (
        <AlertCircleIcon className="size-3.5 text-destructive-text" />
      )}
      <span
        className={cn(
          "text-sm",
          step.status === "complete" && "text-success-text",
          step.status === "active" && "font-medium text-foreground",
          step.status === "pending" && "text-muted-foreground",
          step.status === "error" && "text-destructive-text",
        )}
      >
        {step.label}
      </span>
    </div>
  );
}

export interface InstallLogOutputProps {
  logs: string[];
  visible: boolean;
  onToggle: () => void;
}

export function InstallLogOutput({
  logs,
  visible,
  onToggle,
}: InstallLogOutputProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current && visible) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [logs, visible]);

  return (
    <div className="mt-1">
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center gap-1.5 text-muted-foreground text-xs transition-colors hover:text-foreground"
      >
        <ChevronRightIcon
          className={cn(
            "size-3 transition-transform duration-200",
            visible && "rotate-90",
          )}
        />
        {visible ? "Hide logs" : "Show logs"}
        {logs.length > 0 && (
          <span className="text-muted-foreground">({logs.length})</span>
        )}
      </button>
      <div
        className={cn(
          "overflow-hidden transition-[max-height] duration-300 ease-in-out",
          visible ? "max-h-40" : "max-h-0",
        )}
      >
        <div
          ref={scrollRef}
          className="mt-2 max-h-36 overflow-y-auto rounded-md border border-border bg-foreground/3 p-3 font-mono text-[11px] text-muted-foreground leading-relaxed"
        >
          {logs.length === 0 ? (
            <span className="italic">Waiting for output...</span>
          ) : (
            logs.map((line, i) => (
              <div key={i} className="whitespace-pre-wrap break-all">
                {line}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export interface CliSetupShellProps {
  variant?: "default" | "embedded";
  status: SetupStatus;
  isInstalling: boolean;
  error: string | null;
  installSteps: StepInfo[];
  installLogs: string[];
  installLogsVisible: boolean;
  onToggleInstallLogs: () => void;
  onCheckStatus: () => Promise<void> | void;
  checkingLabel: string;
  installingTitle: string;
  readyTitle: string;
  readySubtitle: string;
  errorTitle: string;
  renderIntermediate?: (surfaceClass: string) => ReactNode;
  renderNotInstalled: (surfaceClass: string) => ReactNode;
  renderNotAuthenticated: (surfaceClass: string) => ReactNode;
}

export function CliSetupShell({
  variant = "default",
  status,
  isInstalling,
  error,
  installSteps,
  installLogs,
  installLogsVisible,
  onToggleInstallLogs,
  onCheckStatus,
  checkingLabel,
  installingTitle,
  readyTitle,
  readySubtitle,
  errorTitle,
  renderIntermediate,
  renderNotInstalled,
  renderNotAuthenticated,
}: CliSetupShellProps) {
  const hasCheckedRef = useRef(false);
  const isEmbedded = variant === "embedded";
  const surfaceClass = getSetupSurfaceClass(isEmbedded);

  useEffect(() => {
    if (!hasCheckedRef.current) {
      hasCheckedRef.current = true;
      void onCheckStatus();
    }
  }, [onCheckStatus]);

  if (status === "checking") {
    return (
      <div
        className={cn(
          "flex w-full items-center justify-center gap-2",
          isEmbedded
            ? "px-4 py-3"
            : "rounded-xl border border-border bg-muted/30 px-5 py-4",
        )}
      >
        <LoaderIcon className="size-4 animate-spin text-muted-foreground" />
        <span className="text-muted-foreground text-sm">{checkingLabel}</span>
      </div>
    );
  }

  if (isInstalling) {
    return (
      <div className={surfaceClass}>
        <div className="flex items-center gap-2">
          <TerminalIcon className="size-5 shrink-0 text-muted-foreground" />
          <p className="font-medium text-sm">{installingTitle}</p>
        </div>
        <div className="space-y-0 pl-1">
          {installSteps.map((step) => (
            <SetupStepRow key={step.id} step={step} />
          ))}
        </div>
        <InstallLogOutput
          logs={installLogs}
          visible={installLogsVisible}
          onToggle={onToggleInstallLogs}
        />
      </div>
    );
  }

  const intermediateContent = renderIntermediate?.(surfaceClass);
  if (intermediateContent) {
    return <>{intermediateContent}</>;
  }

  if (status === "ready") {
    return (
      <div
        className={cn(
          "w-full",
          isEmbedded ? "" : "rounded-xl border border-border bg-muted/30",
        )}
      >
        <div className="flex min-w-0 items-center gap-3 px-4 py-3.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-success/20 bg-success/10 text-success-text">
            <CheckCircle2Icon className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="font-semibold text-sm">{readyTitle}</span>
            <p className="mt-0.5 truncate text-muted-foreground text-xs">
              {readySubtitle}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className={getSetupSurfaceClass(isEmbedded, "error")}>
        <div className="flex items-center gap-2">
          <AlertCircleIcon className="size-5 shrink-0 text-destructive-text" />
          <p className="font-medium text-sm">{errorTitle}</p>
        </div>
        {error && (
          <p className="text-muted-foreground text-xs leading-relaxed">
            {error}
          </p>
        )}
        <Button
          variant="outline"
          size="sm"
          className="gap-2"
          onClick={() => void onCheckStatus()}
        >
          <RefreshCwIcon className="size-3.5" />
          Retry
        </Button>
      </div>
    );
  }

  if (status === "not-installed") {
    return <>{renderNotInstalled(surfaceClass)}</>;
  }

  return <>{renderNotAuthenticated(surfaceClass)}</>;
}
