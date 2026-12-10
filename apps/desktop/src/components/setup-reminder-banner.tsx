import { useProjectStore } from "@/stores/project-store";

import { useSetupFlowStore } from "@/stores/setup-flow-store";

import { dispatchOpenProjectWizard } from "@/lib/home-flow-events";

import { InlineBanner } from "@/components/ui/inline-banner";

import { useClaudeSetupStore } from "@/stores/claude-setup-store";

import { useUvSetupStore } from "@/stores/uv-setup-store";

import { useSettingsStore } from "@/stores/settings-store";

import { isNativeBackend } from "@/lib/agent-backend";

import { useEffect, useMemo, useState } from "react";

const DISMISS_KEY = "devprism.setup-banner-dismissed";
const DISMISS_AT_KEY = "devprism.setup-banner-dismissed-at";

/** Banner dismissal lasts 3 days, then it may remind once more. */
const BANNER_DISMISS_TTL_MS = 3 * 24 * 60 * 60 * 1000;

function bannerDismissed(): boolean {
  try {
    if (localStorage.getItem(DISMISS_KEY) !== "1") return false;
    const raw = localStorage.getItem(DISMISS_AT_KEY);
    const at = raw ? Number(raw) : Number.NaN;
    if (!Number.isFinite(at)) return true;
    return Date.now() - at < BANNER_DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

function dismissBanner(): void {
  try {
    localStorage.setItem(DISMISS_KEY, "1");
    localStorage.setItem(DISMISS_AT_KEY, String(Date.now()));
  } catch {
    /* storage unavailable */
  }
}

export function SetupReminderBanner({
  onOpenSettings,
}: {
  onOpenSettings: () => void;
}) {
  const agentBackend = useSettingsStore((s) => s.agentBackend);
  const isNative = isNativeBackend(agentBackend);

  const onboardingDeferred = useSetupFlowStore((s) => s.onboardingDeferred);

  const onboardingComplete = useSetupFlowStore((s) => s.onboardingComplete);

  const wizardActive = useSetupFlowStore((s) => s.wizardActive);

  const hasProjects = useProjectStore((s) => s.recentProjects.length > 0);

  const claudeStatus = useClaudeSetupStore((s) => s.status);

  const uvStatus = useUvSetupStore((s) => s.status);

  const checkClaude = useClaudeSetupStore((s) => s.checkStatus);

  const checkUv = useUvSetupStore((s) => s.checkStatus);

  const [dismissed, setDismissed] = useState(() => bannerDismissed());

  useEffect(() => {
    void checkClaude();

    void checkUv();
  }, [checkClaude, checkUv]);

  const setupHint = useMemo(() => {
    if (isNative) {
      if (uvStatus === "not-installed") {
        return {
          title: "Install Python (uv) for scientific workflows",

          message:
            "LaTeX editing works now. Install uv from Settings to unlock Python-based skills and tools.",
        };
      }

      if (uvStatus === "checking") return null;

      return null;
    }

    const missing: string[] = [];

    if (claudeStatus !== "ready" && claudeStatus !== "checking") {
      missing.push("AI provider");
    }

    if (uvStatus !== "ready" && uvStatus !== "checking") {
      missing.push("Python (uv)");
    }

    if (missing.length === 0) return null;

    return {
      title: "Finish environment setup",

      message: `Configure ${missing.join(" and ")} in Settings to unlock the full AI writing experience.`,
    };
  }, [claudeStatus, isNative, uvStatus]);

  if (dismissed || onboardingComplete || wizardActive) {
    return null;
  }

  if (onboardingDeferred && !hasProjects) {
    return (
      <InlineBanner
        kind="info"
        title="Create your first project"
        message="You skipped environment setup. Create a project to start writing, or open Settings to finish setup when you're ready."
        actionLabel="New project"
        onAction={() => dispatchOpenProjectWizard("template")}
        secondaryActionLabel="Open Settings"
        onSecondaryAction={onOpenSettings}
        onDismiss={() => {
          dismissBanner();

          setDismissed(true);
        }}
        className="rounded-none border-x-0 border-t-0"
      />
    );
  }

  if (onboardingDeferred || !setupHint) {
    return null;
  }

  return (
    <InlineBanner
      kind="info"
      title={setupHint.title}
      message={setupHint.message}
      actionLabel="Open Settings"
      onAction={onOpenSettings}
      onDismiss={() => {
        dismissBanner();

        setDismissed(true);
      }}
      className="rounded-none border-x-0 border-t-0"
    />
  );
}
