import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  advanceSteps,
  appendInstallLog,
  completeAllSteps,
  createInitialSteps,
  failActiveStep,
  INSTALL_LOG_LIMIT,
  type StepInfo,
} from "@/stores/cli-setup-shared";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";
import { useGroqSetupStore } from "@/stores/groq-setup-store";

const SAMPLE_STEPS: StepInfo[] = [
  { id: "installing", label: "Installing", status: "pending" },
  { id: "verifying", label: "Verifying", status: "pending" },
  { id: "complete", label: "Ready", status: "pending" },
];

const SAMPLE_ORDER = ["installing", "verifying", "complete"];

describe("cli-setup-shared pure helpers", () => {
  it("createInitialSteps clones steps without mutating the source array", () => {
    const cloned = createInitialSteps(SAMPLE_STEPS);
    expect(cloned).toEqual(SAMPLE_STEPS);
    expect(cloned).not.toBe(SAMPLE_STEPS);
    expect(cloned[0]).not.toBe(SAMPLE_STEPS[0]);
  });

  it("createInitialSteps activates the first step when activateFirst is true", () => {
    const initialized = createInitialSteps(SAMPLE_STEPS, true);
    expect(initialized.map((s) => s.status)).toEqual([
      "active",
      "pending",
      "pending",
    ]);
    expect(SAMPLE_STEPS[0].status).toBe("pending");
  });

  it("advanceSteps marks earlier steps complete and target step active", () => {
    const steps = createInitialSteps(SAMPLE_STEPS, true);
    const next = advanceSteps(steps, "verifying", SAMPLE_ORDER);
    expect(next.map((s) => s.status)).toEqual([
      "complete",
      "active",
      "pending",
    ]);
  });

  it("advanceSteps preserves error status on earlier steps", () => {
    const steps: StepInfo[] = [
      { id: "installing", label: "Installing", status: "error" },
      { id: "verifying", label: "Verifying", status: "pending" },
      { id: "complete", label: "Ready", status: "pending" },
    ];
    const next = advanceSteps(steps, "complete", SAMPLE_ORDER);
    expect(next.map((s) => s.status)).toEqual(["error", "complete", "active"]);
  });

  it("failActiveStep marks only active steps as error", () => {
    const steps: StepInfo[] = [
      { id: "installing", label: "Installing", status: "complete" },
      { id: "verifying", label: "Verifying", status: "active" },
      { id: "complete", label: "Ready", status: "pending" },
    ];
    const failed = failActiveStep(steps);
    expect(failed.map((s) => s.status)).toEqual([
      "complete",
      "error",
      "pending",
    ]);
  });

  it("completeAllSteps marks every step as complete", () => {
    const steps = createInitialSteps(SAMPLE_STEPS, true);
    const done = completeAllSteps(steps);
    expect(done.map((s) => s.status)).toEqual([
      "complete",
      "complete",
      "complete",
    ]);
  });

  it("appendInstallLog appends lines and caps stored logs at 200 lines", () => {
    let logs: string[] = [];
    for (let i = 1; i <= INSTALL_LOG_LIMIT + 25; i++) {
      logs = appendInstallLog(logs, `line-${i}`);
    }
    expect(logs).toHaveLength(INSTALL_LOG_LIMIT);
    expect(logs[0]).toBe("line-26");
    expect(logs[logs.length - 1]).toBe(`line-${INSTALL_LOG_LIMIT + 25}`);
  });
});

describe("shared install() listener lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCursorSetupStore.setState({
      status: "not-installed",
      isInstalling: false,
      isLoggingIn: false,
      isSavingApiKey: false,
      error: null,
      version: null,
      installLogs: [],
      installLogsVisible: false,
    });
    useGroqSetupStore.setState({
      status: "not-installed",
      isInstalling: false,
      isVerifyingKey: false,
      error: null,
      version: null,
      apiKeyConfigured: false,
      installLogs: [],
      installLogsVisible: false,
    });
  });

  it("streams install-output logs, caps at 200 lines, completes steps, and unsubscribes on success (Cursor)", async () => {
    const unlisten = vi.fn();
    let emitLog: ((event: { payload: string }) => void) | undefined;

    vi.mocked(listen).mockImplementationOnce(async (eventName, handler) => {
      expect(eventName).toBe("install-output");
      emitLog = handler as unknown as (event: { payload: string }) => void;
      return unlisten;
    });

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "install_cursor_cli") {
        for (let i = 1; i <= 205; i++) {
          emitLog?.({ payload: `cursor-log-${i}` });
        }
        return undefined;
      }
      if (command === "check_cursor_cli_status") {
        return {
          installed: true,
          authenticated: false,
          binary_path: "/usr/local/bin/cursor",
          version: "1.2.3",
        };
      }
      return undefined;
    });

    await useCursorSetupStore.getState().install();

    const state = useCursorSetupStore.getState();
    expect(invoke).toHaveBeenCalledWith("install_cursor_cli");
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(state.isInstalling).toBe(false);
    expect(state.error).toBeNull();
    expect(state.installSteps.every((s) => s.status === "complete")).toBe(true);
    expect(state.installLogs).toHaveLength(200);
    expect(state.installLogs[0]).toBe("cursor-log-6");
    expect(state.installLogs[199]).toBe("cursor-log-205");
  });

  it("marks the active step as error and cleans up the install-output listener on failure (Groq)", async () => {
    const unlisten = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(unlisten);
    vi.mocked(invoke).mockRejectedValueOnce(new Error("npm install failed"));

    await useGroqSetupStore.getState().install();

    const state = useGroqSetupStore.getState();
    expect(invoke).toHaveBeenCalledWith("install_groq_cli");
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(state.isInstalling).toBe(false);
    expect(state.error).toBe("npm install failed");
    expect(state.installSteps[0].status).toBe("error");
    expect(state.installSteps[1].status).toBe("pending");
    expect(state.installSteps[2].status).toBe("pending");
  });
});
