import { useEffect, useRef, useState } from "react";
import {
  DownloadIcon,
  KeyRoundIcon,
  LoaderIcon,
  LogInIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  getSetupSurfaceClass,
  SetupCheckingCard,
  SetupErrorCard,
  SetupInstallingCard,
  SetupReadyCard,
} from "@/components/cli-setup-primitives";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";

interface CursorSetupProps {
  variant?: "default" | "embedded";
}

export function CursorSetup({ variant = "default" }: CursorSetupProps = {}) {
  const [apiKey, setApiKey] = useState("");
  const hasCheckedRef = useRef(false);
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

  const isEmbedded = variant === "embedded";

  useEffect(() => {
    if (!hasCheckedRef.current) {
      hasCheckedRef.current = true;
      void checkStatus();
    }
  }, [checkStatus]);

  const handleSaveApiKey = async (event: React.FormEvent) => {
    event.preventDefault();
    const success = await saveApiKey(apiKey);
    if (success) setApiKey("");
  };

  if (status === "checking") {
    return (
      <SetupCheckingCard
        label="Checking Cursor CLI..."
        isEmbedded={isEmbedded}
      />
    );
  }

  if (isInstalling) {
    return (
      <SetupInstallingCard
        title="Installing Cursor CLI"
        steps={installSteps}
        logs={installLogs}
        logsVisible={installLogsVisible}
        onToggleLogs={toggleInstallLogs}
        isEmbedded={isEmbedded}
      />
    );
  }

  if (isLoggingIn) {
    return (
      <div className={getSetupSurfaceClass(isEmbedded)}>
        <div className="flex items-center gap-2">
          <LogInIcon className="size-5 shrink-0 text-muted-foreground" />
          <p className="font-medium text-sm">Signing in to Cursor</p>
        </div>
        <p className="text-center text-[11px] text-muted-foreground">
          Complete the sign-in in your browser to continue.
        </p>
      </div>
    );
  }

  if (status === "ready") {
    return (
      <SetupReadyCard
        title="Cursor CLI"
        subtitle={`Authenticated${version ? ` · ${version}` : ""}`}
        isEmbedded={isEmbedded}
      />
    );
  }

  if (status === "error") {
    return (
      <SetupErrorCard
        title="Cursor setup error"
        error={error}
        onRetry={() => void checkStatus()}
        isEmbedded={isEmbedded}
      />
    );
  }

  if (status === "not-installed") {
    return (
      <div className={getSetupSurfaceClass(isEmbedded)}>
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
    );
  }

  // not-authenticated
  return (
    <div className={getSetupSurfaceClass(isEmbedded)}>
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
        <p className="text-muted-foreground text-xs">Cursor CLI {version}</p>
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
        {error && <p className="text-destructive text-xs">{error}</p>}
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
  );
}
