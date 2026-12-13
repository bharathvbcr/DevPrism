import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { GROQ_DEFAULT_MODEL, GROQ_PROVIDER_BASE } from "@/lib/agent-backend";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import {
  createCliInstallActions,
  createInitialSteps,
  type SetupStatus,
  type StepInfo,
  type StepStatus,
} from "./cli-setup-shared";

export type { StepInfo, StepStatus };

interface GroqCliStatus {
  installed: boolean;
  binary_path: string | null;
  version: string | null;
  api_key_configured: boolean;
}

interface GroqSetupState {
  status: SetupStatus;
  isInstalling: boolean;
  isVerifyingKey: boolean;
  error: string | null;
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
  _failCurrentStep: (error: string) => void;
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
  version: null,
  apiKeyConfigured: false,
  installSteps: createInitialSteps(INSTALL_STEPS),
  installLogs: [],
  installLogsVisible: false,

  checkStatus: async () => {
    set({ status: "checking", error: null });
    try {
      const result = await invoke<GroqCliStatus>("check_groq_cli_status");
      set({
        version: result.version,
        apiKeyConfigured: result.api_key_configured,
        status: result.api_key_configured
          ? "ready"
          : result.installed
            ? "not-authenticated"
            : "not-installed",
      });
    } catch (err: unknown) {
      set({
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  ...createCliInstallActions(set, get, {
    installCommand: "install_groq_cli",
    installSteps: INSTALL_STEPS,
    stepOrder: STEP_ORDER,
  }),

  verifyApiKey: async (apiKey) => {
    set({ isVerifyingKey: true, error: null });
    try {
      await invoke("verify_groq_api_key", {
        apiKey,
        baseUrl: GROQ_PROVIDER_BASE,
      });
      await invoke("verify_openai_compatible_api_key", {
        apiKey,
        baseUrl: GROQ_PROVIDER_BASE,
        model: GROQ_DEFAULT_MODEL,
      });
      await invoke("save_anthropic_api_key", {
        apiKey,
        baseUrl: GROQ_PROVIDER_BASE,
        provider: "openai-compatible",
        model: GROQ_DEFAULT_MODEL,
        credentialLabel: "Groq",
      });
      set({ isVerifyingKey: false });
      await useClaudeSetupStore.getState().listApiCredentials();
      await get().checkStatus();
      return true;
    } catch (err: unknown) {
      set({
        isVerifyingKey: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },

  listModels: async (apiKey) => {
    return invoke<string[]>("list_groq_models", { apiKey });
  },
}));

export { GROQ_DEFAULT_MODEL, GROQ_PROVIDER_BASE };
