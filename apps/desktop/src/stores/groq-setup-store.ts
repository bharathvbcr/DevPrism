import { invoke } from "@tauri-apps/api/core";
import { GROQ_DEFAULT_MODEL, GROQ_PROVIDER_BASE } from "@/lib/agent-backend";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import {
  createCliSetupStore,
  type StepInfo,
} from "@/stores/create-cli-setup-store";

export type { StepInfo };

interface GroqCliStatus {
  installed: boolean;
  binary_path: string | null;
  version: string | null;
  api_key_configured: boolean;
}

interface GroqExtraState {
  isVerifyingKey: boolean;
  apiKeyConfigured: boolean;
  verifyApiKey: (apiKey: string) => Promise<boolean>;
  listModels: (apiKey: string) => Promise<string[]>;
}

const INSTALL_STEPS: StepInfo[] = [
  { id: "installing", label: "Installing groq-code-cli", status: "pending" },
  { id: "verifying", label: "Verifying installation", status: "pending" },
  { id: "complete", label: "Ready to use", status: "pending" },
];

export const useGroqSetupStore = createCliSetupStore<
  GroqCliStatus,
  GroqExtraState
>({
  toolName: "Groq",
  checkCommand: "check_groq_cli_status",
  installCommand: "install_groq_cli",
  installSteps: INSTALL_STEPS,
  mapCheckResult: (result) => ({
    version: result.version,
    apiKeyConfigured: result.api_key_configured,
    status: result.api_key_configured
      ? "ready"
      : result.installed
        ? "not-authenticated"
        : "not-installed",
  }),
  extend: (set, get) => ({
    isVerifyingKey: false,
    apiKeyConfigured: false,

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
  }),
});

export { GROQ_DEFAULT_MODEL, GROQ_PROVIDER_BASE };
