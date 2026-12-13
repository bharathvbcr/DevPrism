import { create } from "zustand";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { GROQ_DEFAULT_MODEL, GROQ_PROVIDER_BASE } from "@/lib/agent-backend";
import { createLogger } from "@/lib/debug/logger";
import {
  invokeSetup,
  listenSetup,
  type SetupError,
} from "@/lib/runtime/setup-client";
import { createSetupError } from "@/lib/setup-error";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";

const log = createLogger("groq-setup");

interface GroqCliStatus {
  installed: boolean;
  binary_path: string | null;
  version: string | null;
  api_key_configured: boolean;
}

type SetupStatus =
  | "checking"
  | "not-installed"
  | "not-authenticated"
  | "ready"
  | "error";

type StepStatus = "pending" | "active" | "complete" | "error";

export interface StepInfo {
  id: string;
  label: string;
  status: StepStatus;
}

interface GroqSetupState {
  status: SetupStatus;
  isInstalling: boolean;
  isVerifyingKey: boolean;
  error: string | null;
  setupError: SetupError | null;
  version: string | null;
  apiKeyConfigured: boolean;
  installSteps: StepInfo[];
  installLogs: string[];
  installLogsVisible: boolean;
  checkStatus: () => Promise<void>;
  install: () => Promise<void>;
  verifyApiKey: (apiKey: string) => Promise<boolean>;
  listModels: (apiKey: string) => Promise<string[]>;
  toggleInstallLogs: () => void;
  _appendInstallLog: (line: string) => void;
  _advanceInstallStep: (stepId: string) => void;
  _failCurrentStep: (error: SetupError) => void;
  _finishInstall: (success: boolean) => void;
}

const INSTALL_STEPS: StepInfo[] = [
  { id: "installing", label: "Installing groq-code-cli", status: "pending" },
  { id: "verifying", label: "Verifying installation", status: "pending" },
  { id: "complete", label: "Ready to use", status: "pending" },
];

const STEP_ORDER = ["installing", "verifying", "complete"];

export const useGroqSetupStore = create<GroqSetupState>((set, get) => ({
  status: "checking",
  isInstalling: false,
  isVerifyingKey: false,
  error: null,
  setupError: null,
  version: null,
  apiKeyConfigured: false,
  installSteps: INSTALL_STEPS.map((s) => ({ ...s })),
  installLogs: [],
  installLogsVisible: false,

  checkStatus: async () => {
    set({ status: "checking", error: null, setupError: null });
    const res = await invokeSetup<GroqCliStatus>(
      "check_groq_cli_status",
      undefined,
      {
        toolName: "Groq",
        action: "check",
        logger: log,
      },
    );
    if (!res.ok) {
      set({
        status: "error",
        error: res.error.summary,
        setupError: res.error,
      });
      return;
    }

    const result = res.data;
    if (!result || typeof result !== "object") {
      const setupError = createSetupError(
        new TypeError("Invalid Groq CLI status response"),
        {
          toolName: "Groq",
          action: "check",
          logger: log,
          command: "check_groq_cli_status",
        },
      );
      set({
        status: "error",
        error: setupError.summary,
        setupError,
      });
      return;
    }
    set({
      version: result.version,
      apiKeyConfigured: result.api_key_configured,
      status: result.api_key_configured
        ? "ready"
        : result.installed
          ? "not-authenticated"
          : "not-installed",
    });
  },

  install: async () => {
    set({
      isInstalling: true,
      error: null,
      setupError: null,
      installLogs: [],
      installSteps: INSTALL_STEPS.map((s) => ({ ...s })),
    });
    get()._advanceInstallStep("installing");

    let unlisten: UnlistenFn | undefined;
    try {
      unlisten = await listenSetup<string>(
        "install-output",
        (event) => {
          get()._appendInstallLog(event.payload);
        },
        { logger: log },
      );
      const res = await invokeSetup<void>("install_groq_cli", undefined, {
        toolName: "Groq",
        action: "install",
        logger: log,
      });
      if (!res.ok) {
        get()._failCurrentStep(res.error);
        get()._finishInstall(false);
        return;
      }
      get()._advanceInstallStep("verifying");
      await get().checkStatus();
      get()._finishInstall(true);
    } finally {
      unlisten?.();
    }
  },

  verifyApiKey: async (apiKey) => {
    set({ isVerifyingKey: true, error: null, setupError: null });
    const verifyGroq = await invokeSetup<void>(
      "verify_groq_api_key",
      {
        apiKey,
        baseUrl: GROQ_PROVIDER_BASE,
      },
      {
        toolName: "Groq",
        action: "verify",
        logger: log,
      },
    );
    if (!verifyGroq.ok) {
      set({
        isVerifyingKey: false,
        error: verifyGroq.error.summary,
        setupError: verifyGroq.error,
      });
      return false;
    }

    const verifyCompat = await invokeSetup<void>(
      "verify_openai_compatible_api_key",
      {
        apiKey,
        baseUrl: GROQ_PROVIDER_BASE,
        model: GROQ_DEFAULT_MODEL,
      },
      {
        toolName: "Groq",
        action: "verify",
        logger: log,
      },
    );
    if (!verifyCompat.ok) {
      set({
        isVerifyingKey: false,
        error: verifyCompat.error.summary,
        setupError: verifyCompat.error,
      });
      return false;
    }

    const saveKey = await invokeSetup<void>(
      "save_anthropic_api_key",
      {
        apiKey,
        baseUrl: GROQ_PROVIDER_BASE,
        provider: "openai-compatible",
        model: GROQ_DEFAULT_MODEL,
        credentialLabel: "Groq",
      },
      {
        toolName: "Groq",
        action: "verify",
        logger: log,
      },
    );
    if (!saveKey.ok) {
      set({
        isVerifyingKey: false,
        error: saveKey.error.summary,
        setupError: saveKey.error,
      });
      return false;
    }

    set({ isVerifyingKey: false });
    await useClaudeSetupStore.getState().listApiCredentials();
    await get().checkStatus();
    return true;
  },

  listModels: async (apiKey) => {
    const res = await invokeSetup<string[]>(
      "list_groq_models",
      { apiKey },
      {
        toolName: "Groq",
        action: "load",
        logger: log,
      },
    );
    if (!res.ok) {
      set({ error: res.error.summary, setupError: res.error });
      return [];
    }
    return res.data;
  },

  toggleInstallLogs: () =>
    set((s) => ({ installLogsVisible: !s.installLogsVisible })),

  _appendInstallLog: (line) =>
    set((s) => ({ installLogs: [...s.installLogs, line] })),

  _advanceInstallStep: (stepId) =>
    set((s) => {
      const idx = STEP_ORDER.indexOf(stepId);
      return {
        installSteps: s.installSteps.map((step, i) => ({
          ...step,
          status: i < idx ? "complete" : i === idx ? "active" : step.status,
        })),
      };
    }),

  _failCurrentStep: (error) =>
    set((s) => ({
      error: error.summary,
      setupError: error,
      installSteps: s.installSteps.map((step) =>
        step.status === "active" ? { ...step, status: "error" as const } : step,
      ),
    })),

  _finishInstall: (success) => {
    if (success) {
      set((s) => ({
        isInstalling: false,
        installSteps: s.installSteps.map((step) => ({
          ...step,
          status: "complete" as const,
        })),
      }));
      void get().checkStatus();
    } else {
      set({ isInstalling: false });
    }
  },
}));

export { GROQ_DEFAULT_MODEL, GROQ_PROVIDER_BASE };
