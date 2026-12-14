import { invoke } from "@tauri-apps/api/core";
import {
  createCliSetupStore,
  type StepInfo,
} from "@/stores/create-cli-setup-store";

export type { StepInfo };

interface CursorCliStatus {
  installed: boolean;
  authenticated: boolean;
  binary_path: string | null;
  version: string | null;
}

interface CursorExtraState {
  isLoggingIn: boolean;
  isSavingApiKey: boolean;
  login: () => Promise<void>;
  saveApiKey: (apiKey: string) => Promise<boolean>;
}

const INSTALL_STEPS: StepInfo[] = [
  { id: "installing", label: "Installing Cursor CLI", status: "pending" },
  { id: "verifying", label: "Verifying installation", status: "pending" },
  { id: "complete", label: "Ready to use", status: "pending" },
];

export const useCursorSetupStore = createCliSetupStore<
  CursorCliStatus,
  CursorExtraState
>({
  toolName: "Cursor CLI",
  checkCommand: "check_cursor_cli_status",
  installCommand: "install_cursor_cli",
  installSteps: INSTALL_STEPS,
  mapCheckResult: (result) => ({
    version: result.version,
    status: result.authenticated
      ? "ready"
      : result.installed
        ? "not-authenticated"
        : "not-installed",
  }),
  extend: (set, get) => ({
    isLoggingIn: false,
    isSavingApiKey: false,

    login: async () => {
      set({ isLoggingIn: true, error: null });
      try {
        await invoke("login_cursor_cli");
        await get().checkStatus();
        set({ isLoggingIn: false });
      } catch (err: unknown) {
        set({
          isLoggingIn: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },

    saveApiKey: async (apiKey) => {
      set({ isSavingApiKey: true, error: null });
      try {
        await invoke("save_cursor_api_key", { apiKey });
        await get().checkStatus();
        set({ isSavingApiKey: false });
        return true;
      } catch (err: unknown) {
        set({
          isSavingApiKey: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    },
  }),
});
