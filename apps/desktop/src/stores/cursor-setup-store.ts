import { create } from "zustand";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { createLogger } from "@/lib/debug/logger";
import {
  invokeSetup,
  listenSetup,
  type SetupError,
} from "@/lib/runtime/setup-client";
import { createSetupError } from "@/lib/setup-error";

const log = createLogger("cursor-setup");

interface CursorCliStatus {
  installed: boolean;
  authenticated: boolean;
  binary_path: string | null;
  version: string | null;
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

interface CursorSetupState {
  status: SetupStatus;
  isInstalling: boolean;
  isLoggingIn: boolean;
  isSavingApiKey: boolean;
  error: string | null;
  setupError: SetupError | null;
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
  _failCurrentStep: (error: SetupError) => void;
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
  setupError: null,
  version: null,
  installSteps: INSTALL_STEPS.map((s) => ({ ...s })),
  installLogs: [],
  installLogsVisible: false,

  checkStatus: async () => {
    set({ status: "checking", error: null, setupError: null });
    const res = await invokeSetup<CursorCliStatus>(
      "check_cursor_cli_status",
      undefined,
      {
        toolName: "Cursor CLI",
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
        new TypeError("Invalid Cursor CLI status response"),
        {
          toolName: "Cursor CLI",
          action: "check",
          logger: log,
          command: "check_cursor_cli_status",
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
      status: result.authenticated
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
      const res = await invokeSetup<void>("install_cursor_cli", undefined, {
        toolName: "Cursor CLI",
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

  login: async () => {
    set({ isLoggingIn: true, error: null, setupError: null });
    const res = await invokeSetup<void>("login_cursor_cli", undefined, {
      toolName: "Cursor CLI",
      action: "login",
      logger: log,
    });
    if (!res.ok) {
      set({
        isLoggingIn: false,
        error: res.error.summary,
        setupError: res.error,
      });
      return;
    }
    await get().checkStatus();
    set({ isLoggingIn: false });
  },

  saveApiKey: async (apiKey) => {
    set({ isSavingApiKey: true, error: null, setupError: null });
    const res = await invokeSetup<void>(
      "save_cursor_api_key",
      { apiKey },
      {
        toolName: "Cursor CLI",
        action: "verify",
        logger: log,
      },
    );
    if (!res.ok) {
      set({
        isSavingApiKey: false,
        error: res.error.summary,
        setupError: res.error,
      });
      return false;
    }
    await get().checkStatus();
    set({ isSavingApiKey: false });
    return true;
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
