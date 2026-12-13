import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2Icon,
  AlertCircleIcon,
  DownloadIcon,
  Loader2Icon,
  TerminalIcon,
  FolderIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { SetupErrorCallout } from "@/components/setup-error-callout";
import { listenSetup } from "@/lib/runtime/setup-client";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { useDocumentStore } from "@/stores/document-store";
import { cn } from "@/lib/utils";

interface UvSetupDialogProps {
  open: boolean;
  onClose: () => void;
}

export function UvSetupDialog({ open, onClose }: UvSetupDialogProps) {
  const status = useUvSetupStore((s) => s.status);
  const isInstalling = useUvSetupStore((s) => s.isInstalling);
  const error = useUvSetupStore((s) => s.error);
  const setupError = useUvSetupStore((s) => s.setupError);
  const version = useUvSetupStore((s) => s.version);
  const venvReady = useUvSetupStore((s) => s.venvReady);
  const venvPath = useUvSetupStore((s) => s.venvPath);
  const pythonPath = useUvSetupStore((s) => s.pythonPath);
  const checkStatus = useUvSetupStore((s) => s.checkStatus);
  const install = useUvSetupStore((s) => s.install);
  const setupVenv = useUvSetupStore((s) => s.setupVenv);
  const _finishInstall = useUvSetupStore((s) => s._finishInstall);

  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const hasCheckedRef = useRef(false);
  const [isSettingUpVenv, setIsSettingUpVenv] = useState(false);

  // Check status when dialog opens
  useEffect(() => {
    if (open && !hasCheckedRef.current) {
      hasCheckedRef.current = true;
      checkStatus();
    }
    if (!open) {
      hasCheckedRef.current = false;
    }
  }, [open, checkStatus]);

  // Listen for install completion events
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void listenSetup<boolean>("uv-install-complete", (event) => {
      _finishInstall(event.payload);
    }).then((fn) => {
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
  }, [_finishInstall]);

  const handleSetupVenv = async () => {
    if (projectRoot) {
      setIsSettingUpVenv(true);
      try {
        await setupVenv(projectRoot);
      } finally {
        setIsSettingUpVenv(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-full max-w-[34rem] overflow-hidden sm:max-w-[34rem]">
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2 pr-8">
            <TerminalIcon className="size-5 shrink-0" />
            <span className="min-w-0 truncate">Python Environment (uv)</span>
          </DialogTitle>
          <DialogDescription>
            Manage the Python virtual environment for this project.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4 py-2">
          {/* uv status */}
          <div className="flex min-w-0 items-center gap-3 overflow-hidden rounded-lg border p-3">
            <StatusIcon status={status} isInstalling={isInstalling} />
            <div className="min-w-0 flex-1 overflow-hidden">
              <div className="font-medium text-sm">
                {status === "checking"
                  ? "Checking uv..."
                  : status === "not-installed"
                    ? "uv not installed"
                    : status === "ready"
                      ? "uv installed"
                      : "Error"}
              </div>
              {version && (
                <div className="truncate text-muted-foreground text-xs">
                  {version}
                </div>
              )}
              {(setupError || error) && (
                <SetupErrorCallout
                  className="mt-2"
                  error={setupError ?? error ?? ""}
                  onRetry={() => void checkStatus()}
                  onInstall={() => void install()}
                />
              )}
            </div>
            {status === "not-installed" && !isInstalling && (
              <Button size="sm" onClick={install}>
                <DownloadIcon className="mr-1.5 size-3.5" />
                Install
              </Button>
            )}
            {isInstalling && (
              <Button size="sm" disabled>
                <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                Installing...
              </Button>
            )}
          </div>

          {/* venv status — only show when uv is ready */}
          {status === "ready" && (
            <div className="flex min-w-0 items-center gap-3 overflow-hidden rounded-lg border p-3">
              <div
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-full",
                  venvReady
                    ? "bg-accent text-accent-foreground"
                    : "bg-muted text-muted-foreground",
                )}
              >
                <FolderIcon className="size-4" />
              </div>
              <div className="min-w-0 flex-1 overflow-hidden">
                <div className="font-medium text-sm">
                  {venvReady
                    ? "Virtual Environment Active"
                    : "No Virtual Environment"}
                </div>
                {venvPath && (
                  <div
                    className="max-w-full break-all text-muted-foreground text-xs leading-snug"
                    title={venvPath}
                  >
                    {venvPath}
                  </div>
                )}
                {pythonPath && (
                  <div
                    className="truncate text-muted-foreground text-xs"
                    title={pythonPath}
                  >
                    Python: {pythonPath.split(/[/\\]/).pop()}
                  </div>
                )}
              </div>
              {!venvReady && projectRoot && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleSetupVenv}
                  disabled={isSettingUpVenv}
                >
                  {isSettingUpVenv ? (
                    <>
                      <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                      Setting up…
                    </>
                  ) : (
                    "Setup .venv"
                  )}
                </Button>
              )}
            </div>
          )}

          {/* Info text */}
          {status === "ready" && venvReady && (
            <p className="max-w-full break-words text-muted-foreground text-xs leading-relaxed">
              Claude Code and DevPrism terminal tools use this environment when
              running Python code. OpenAI-compatible providers use it through
              PowerShell/Bash tool calls. Use{" "}
              <code className="text-foreground">uv pip install</code> to add
              packages.
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StatusIcon({
  status,
  isInstalling,
}: {
  status: string;
  isInstalling: boolean;
}) {
  if (isInstalling || status === "checking") {
    return (
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
        <Loader2Icon className="size-4 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (status === "ready") {
    return (
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-foreground">
        <CheckCircle2Icon className="size-4" />
      </div>
    );
  }
  if (status === "error") {
    return (
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive-tint-foreground">
        <AlertCircleIcon className="size-4" />
      </div>
    );
  }
  // not-installed
  return (
    <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
      <TerminalIcon className="size-4" />
    </div>
  );
}
