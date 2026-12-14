import { useState } from "react";
import {
  DownloadIcon,
  KeyRoundIcon,
  LoaderIcon,
  LogInIcon,
} from "lucide-react";
import { CliSetupShell } from "@/components/cli-setup-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";

interface CursorSetupProps {
  variant?: "default" | "embedded";
}

export function CursorSetup({ variant = "default" }: CursorSetupProps = {}) {
  const [apiKey, setApiKey] = useState("");
  const status = useCursorSetupStore((s) => s.status);
  const isInstalling = useCursorSetupStore((s) => s.isInstalling);
  const isLoggingIn = useCursorSetupStore((s) => s.isLoggingIn);
  const isSavingApiKey = useCursorSetupStore((s) => s.isSavingApiKey);
  const error = useCursorSetupStore((s) => s.error);
  const version = useCursorSetupStore((s) => s.version);
  const installSteps = useCursorSetupStore((s) => s.installSteps);
  const installLogs = useCursorSetupStore((s) => s.installLogs);
  const installLogsVisible = useCursorSetupStore((s) => s.installLogsVisible);
  const toggleInstallLogs = useCursorSetupStore((s) => s.toggleInstallLogs);
  const checkStatus = useCursorSetupStore((s) => s.checkStatus);
  const install = useCursorSetupStore((s) => s.install);
  const login = useCursorSetupStore((s) => s.login);
  const saveApiKey = useCursorSetupStore((s) => s.saveApiKey);

  const handleSaveApiKey = async (event: React.FormEvent) => {
    event.preventDefault();
    const success = await saveApiKey(apiKey);
    if (success) setApiKey("");
  };

  return (
    <CliSetupShell
      variant={variant}
      status={status}
      isInstalling={isInstalling}
      error={error}
      installSteps={installSteps}
      installLogs={installLogs}
      installLogsVisible={installLogsVisible}
      onToggleInstallLogs={toggleInstallLogs}
      onCheckStatus={checkStatus}
      checkingLabel="Checking Cursor CLI..."
      installingTitle="Installing Cursor CLI"
      readyTitle="Cursor CLI"
      readySubtitle={`Authenticated${version ? ` · ${version}` : ""}`}
      errorTitle="Cursor setup error"
      renderIntermediate={(surfaceClass) =>
        isLoggingIn ? (
          <div className={surfaceClass}>
            <div className="flex items-center gap-2">
              <LogInIcon className="size-5 shrink-0 text-muted-foreground" />
              <p className="font-medium text-sm">Signing in to Cursor</p>
            </div>
            <p className="text-center text-[11px] text-muted-foreground">
              Complete the sign-in in your browser to continue.
            </p>
          </div>
        ) : null
      }
      renderNotInstalled={(surfaceClass) => (
        <div className={surfaceClass}>
          <div className="flex items-center gap-2">
            <DownloadIcon className="size-5 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-medium text-sm">Install Cursor CLI</p>
              <p className="text-muted-foreground text-xs">
                Required for the Cursor agent backend.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            className="w-full gap-2"
            onClick={() => void install()}
          >
            <DownloadIcon className="size-3.5" />
            Install Cursor CLI
          </Button>
          <p className="text-center text-[11px] text-muted-foreground">
            Installs via curl https://cursor.com/install
          </p>
        </div>
      )}
      renderNotAuthenticated={(surfaceClass) => (
        <div className={surfaceClass}>
          <div className="flex items-center gap-2">
            <KeyRoundIcon className="size-5 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-medium text-sm">Connect Cursor</p>
              <p className="text-muted-foreground text-xs">
                Sign in with your browser or paste a Cursor API key.
              </p>
            </div>
          </div>
          {version && (
            <p className="text-muted-foreground text-xs">
              Cursor CLI {version}
            </p>
          )}
          <form className="space-y-2" onSubmit={handleSaveApiKey}>
            <div className="space-y-1.5">
              <Label htmlFor="cursor-api-key" className="text-xs">
                Cursor API key
              </Label>
              <Input
                id="cursor-api-key"
                type="password"
                placeholder="key_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                disabled={isSavingApiKey || isLoggingIn}
                autoComplete="off"
              />
            </div>
            {error && <p className="text-destructive-text text-xs">{error}</p>}
            <Button
              type="submit"
              size="sm"
              className="w-full gap-2"
              disabled={!apiKey.trim() || isSavingApiKey || isLoggingIn}
            >
              {isSavingApiKey ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <KeyRoundIcon className="size-3.5" />
              )}
              {isSavingApiKey ? "Saving..." : "Save API key"}
            </Button>
          </form>
          <div className="flex items-center gap-2">
            <div className="h-px flex-1 bg-border" />
            <span className="text-[11px] text-muted-foreground">or</span>
            <div className="h-px flex-1 bg-border" />
          </div>
          <Button
            size="sm"
            variant="outline"
            className="w-full gap-2"
            onClick={() => void login()}
            disabled={isLoggingIn || isSavingApiKey}
          >
            <LogInIcon className="size-3.5" />
            Sign in with Browser
          </Button>
        </div>
      )}
    />
  );
}
