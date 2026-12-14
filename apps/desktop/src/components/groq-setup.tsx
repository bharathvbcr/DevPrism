import { useState } from "react";
import {
  DownloadIcon,
  KeyRoundIcon,
  LoaderIcon,
  RefreshCwIcon,
} from "lucide-react";
import { CliSetupShell } from "@/components/cli-setup-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  GROQ_DEFAULT_MODEL,
  useGroqSetupStore,
} from "@/stores/groq-setup-store";

interface GroqSetupProps {
  variant?: "default" | "embedded";
}

export function GroqSetup({ variant = "default" }: GroqSetupProps = {}) {
  const [apiKey, setApiKey] = useState("");
  const status = useGroqSetupStore((s) => s.status);
  const isInstalling = useGroqSetupStore((s) => s.isInstalling);
  const isVerifyingKey = useGroqSetupStore((s) => s.isVerifyingKey);
  const error = useGroqSetupStore((s) => s.error);
  const version = useGroqSetupStore((s) => s.version);
  const apiKeyConfigured = useGroqSetupStore((s) => s.apiKeyConfigured);
  const installSteps = useGroqSetupStore((s) => s.installSteps);
  const installLogs = useGroqSetupStore((s) => s.installLogs);
  const installLogsVisible = useGroqSetupStore((s) => s.installLogsVisible);
  const toggleInstallLogs = useGroqSetupStore((s) => s.toggleInstallLogs);
  const checkStatus = useGroqSetupStore((s) => s.checkStatus);
  const install = useGroqSetupStore((s) => s.install);
  const verifyApiKey = useGroqSetupStore((s) => s.verifyApiKey);

  const handleVerifyApiKey = async (event: React.FormEvent) => {
    event.preventDefault();
    const success = await verifyApiKey(apiKey);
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
      checkingLabel="Checking Groq..."
      installingTitle="Installing groq-code-cli"
      readyTitle="Groq"
      readySubtitle={`API key configured${version ? ` · groq-code-cli ${version}` : ""}`}
      errorTitle="Groq setup error"
      renderNotInstalled={(surfaceClass) => (
        <div className={surfaceClass}>
          <div className="flex items-center gap-2">
            <KeyRoundIcon className="size-5 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-medium text-sm">Connect Groq</p>
              <p className="text-muted-foreground text-xs">
                Add your Groq API key for the native Groq agent. Optionally
                install groq-code-cli for terminal use.
              </p>
            </div>
          </div>
          <form className="space-y-2" onSubmit={handleVerifyApiKey}>
            <div className="space-y-1.5">
              <Label htmlFor="groq-api-key" className="text-xs">
                Groq API key
              </Label>
              <Input
                id="groq-api-key"
                type="password"
                placeholder="gsk_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                disabled={isVerifyingKey}
                autoComplete="off"
              />
            </div>
            {error && <p className="text-destructive-text text-xs">{error}</p>}
            <Button
              type="submit"
              size="sm"
              className="w-full gap-2"
              disabled={!apiKey.trim() || isVerifyingKey}
            >
              {isVerifyingKey ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <KeyRoundIcon className="size-3.5" />
              )}
              {isVerifyingKey ? "Verifying..." : "Verify API key"}
            </Button>
          </form>
          <div className="flex items-center gap-2">
            <div className="h-px flex-1 bg-border" />
            <span className="text-[11px] text-muted-foreground">optional</span>
            <div className="h-px flex-1 bg-border" />
          </div>
          <Button
            size="sm"
            variant="outline"
            className="w-full gap-2"
            onClick={() => void install()}
          >
            <DownloadIcon className="size-3.5" />
            Install groq-code-cli
          </Button>
          <p className="text-center text-[11px] text-muted-foreground">
            Default model: {GROQ_DEFAULT_MODEL}
          </p>
        </div>
      )}
      renderNotAuthenticated={(surfaceClass) => (
        <div className={surfaceClass}>
          <div className="flex items-center gap-2">
            <KeyRoundIcon className="size-5 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-medium text-sm">Groq API key required</p>
              <p className="text-muted-foreground text-xs">
                {version
                  ? `groq-code-cli ${version} installed — add your API key to chat.`
                  : "Add your Groq API key to use the native Groq agent."}
              </p>
            </div>
          </div>
          <form className="space-y-2" onSubmit={handleVerifyApiKey}>
            <div className="space-y-1.5">
              <Label htmlFor="groq-api-key-auth" className="text-xs">
                Groq API key
              </Label>
              <Input
                id="groq-api-key-auth"
                type="password"
                placeholder="gsk_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                disabled={isVerifyingKey}
                autoComplete="off"
              />
            </div>
            {error && <p className="text-destructive-text text-xs">{error}</p>}
            <Button
              type="submit"
              size="sm"
              className="w-full gap-2"
              disabled={!apiKey.trim() || isVerifyingKey}
            >
              {isVerifyingKey ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <KeyRoundIcon className="size-3.5" />
              )}
              {isVerifyingKey ? "Verifying..." : "Verify API key"}
            </Button>
          </form>
          {!apiKeyConfigured && (
            <Button
              size="sm"
              variant="ghost"
              className="w-full gap-2 text-muted-foreground"
              onClick={() => void checkStatus()}
            >
              <RefreshCwIcon className="size-3.5" />
              Recheck status
            </Button>
          )}
        </div>
      )}
    />
  );
}
