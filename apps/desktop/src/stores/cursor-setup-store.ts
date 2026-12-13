import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import {
  createCliInstallActions,
  createInitialSteps,
  type SetupStatus,
  type StepInfo,
  type StepStatus,
} from "./cli-setup-shared";

export type { StepInfo, StepStatus };

interface CursorCliStatus {
  installed: boolean;
  authenticated: boolean;
  binary_path: string | null;
  version: string | null;
}

interface CursorSetupState {
  status: SetupStatus;
  isInstalling: boolean;
  isLoggingIn: boolean;
  isSavingApiKey: boolean;
  error: string | null;
  version: string | null;
  installSteps: StepInfo[];
  installLogs: string[];
  installLogsVisible: boolean;
  checkStatus: () => Promise<void>;
  install: () => Promise<void>;
  login: () => Promise<void>;
  saveApiKey: (apiKey: string) => Promise<boolean>;
  toggleInstallLogs: () => void;
  _appendInstallLog: (line: string) => void;
  _advanceInstallStep: (stepId: string) => void;
  _failCurrentStep: (error: string) => void;
  _finishInstall: (success: boolean) => void;
}

const INSTALL_STEPS: StepInfo[] = [
  { id: "installing", label: "Installing Cursor CLI", status: "pending" },
  { id: "verifying", label: "Verifying installation", status: "pending" },
  { id: "complete", label: "Ready to use", status: "pending" },
];

const STEP_ORDER = ["installing", "verifying", "complete"];

export const useCursorSetupStore = create<CursorSetupState>((set, get) => ({
  status: "checking",
  isInstalling: false,
  isLoggingIn: false,
  isSavingApiKey: false,
  error: null,
  version: null,
  installSteps: createInitialSteps(INSTALL_STEPS),
  installLogs: [],
  installLogsVisible: false,

  checkStatus: async () => {
    set({ status: "checking", error: null });
    try {
      const result = await invoke<CursorCliStatus>("check_cursor_cli_status");
      set({
        version: result.version,
        status: result.authenticated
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
    installCommand: "install_cursor_cli",
    installSteps: INSTALL_STEPS,
    stepOrder: STEP_ORDER,
  }),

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
}));
