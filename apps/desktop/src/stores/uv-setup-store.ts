import { create } from "zustand";
import { createLogger } from "@/lib/debug/logger";
import { invokeSetup, type SetupError } from "@/lib/runtime/setup-client";
import { createSetupError } from "@/lib/setup-error";

const log = createLogger("uv");

// ─── Types ───

interface UvStatus {
  installed: boolean;
  binary_path: string | null;
  version: string | null;
}

interface VenvInfo {
  venv_path: string;
  python_path: string;
  created: boolean;
}

type UvSetupStatus = "checking" | "not-installed" | "ready" | "error";

interface UvSetupState {
  status: UvSetupStatus;
  isInstalling: boolean;
  error: string | null;
  setupError: SetupError | null;
  version: string | null;
  binaryPath: string | null;

  // venv state
  venvReady: boolean;
  venvPath: string | null;
  pythonPath: string | null;

  // Actions
  checkStatus: () => Promise<void>;
  install: () => Promise<void>;
  setupVenv: (projectPath: string) => Promise<void>;

  // Internal
  _finishInstall: (success: boolean) => void;
}

// ─── Store ───

export const useUvSetupStore = create<UvSetupState>((set, get) => ({
  status: "checking",
  isInstalling: false,
  error: null,
  setupError: null,
  version: null,
  binaryPath: null,

  venvReady: false,
  venvPath: null,
  pythonPath: null,

  checkStatus: async () => {
    set({ status: "checking", error: null, setupError: null });
    const res = await invokeSetup<UvStatus>("check_uv_status", undefined, {
      toolName: "Python (uv)",
      action: "check",
      logger: log,
    });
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
        new TypeError("Invalid uv status response"),
        {
          toolName: "Python (uv)",
          action: "check",
          logger: log,
          command: "check_uv_status",
        },
      );
      set({
        status: "error",
        error: setupError.summary,
        setupError,
      });
      return;
    }
    if (!result.installed) {
      log.info("uv not installed");
      set({ status: "not-installed", version: null, binaryPath: null });
      return;
    }

    log.info(`uv ready: v${result.version}`);
    set({
      status: "ready",
      version: result.version,
      binaryPath: result.binary_path,
    });
  },

  install: async () => {
    set({ isInstalling: true, error: null, setupError: null });
    const res = await invokeSetup<void>("install_uv", undefined, {
      toolName: "Python (uv)",
      action: "install",
      logger: log,
    });
    if (!res.ok) {
      set({
        isInstalling: false,
        status: "error",
        error: res.error.summary,
        setupError: res.error,
      });
    }
    // Completion is driven by the "uv-install-complete" event
  },

  setupVenv: async (projectPath: string) => {
    const res = await invokeSetup<VenvInfo>(
      "setup_project_venv",
      { projectPath },
      {
        toolName: "Python (uv)",
        action: "manage",
        logger: log,
      },
    );
    if (!res.ok) {
      // Don't set error status — uv itself is fine, just venv creation failed
      set({
        venvReady: false,
        venvPath: null,
        pythonPath: null,
      });
      return;
    }
    const info = res.data;
    log.info(`Venv ready at ${info.venv_path}`);
    set({
      venvReady: true,
      venvPath: info.venv_path,
      pythonPath: info.python_path,
    });
  },

  _finishInstall: (success: boolean) => {
    if (success) {
      set({ isInstalling: false });
      get().checkStatus();
    } else {
      const summary =
        "uv installation failed. Check your internet connection and try again.";
      set({
        isInstalling: false,
        status: "error",
        error: summary,
        setupError: {
          summary,
          recommendedAction: "install",
          technicalDetail: "Event: uv-install-complete (success=false)",
        },
      });
    }
  },
}));
