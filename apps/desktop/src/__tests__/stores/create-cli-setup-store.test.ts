import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  advanceSteps,
  appendInstallLog,
  createCliSetupStore,
  failActiveStep,
  INSTALL_LOG_LIMIT,
  type StepInfo,
} from "@/stores/create-cli-setup-store";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";
import { useGroqSetupStore } from "@/stores/groq-setup-store";

const STEPS_TEMPLATE: StepInfo[] = [
  { id: "installing", label: "Installing CLI", status: "pending" },
  { id: "verifying", label: "Verifying installation", status: "pending" },
  { id: "complete", label: "Ready to use", status: "pending" },
];

describe("pure step and log helpers", () => {
  describe("advanceSteps", () => {
    it("sets target step to active and marks earlier steps complete", () => {
      const steps: StepInfo[] = [
        { id: "installing", label: "Installing", status: "active" },
        { id: "verifying", label: "Verifying", status: "pending" },
        { id: "complete", label: "Complete", status: "pending" },
      ];
      const next = advanceSteps(steps, "verifying");
      expect(next.map((s) => s.status)).toEqual([
        "complete",
        "active",
        "pending",
      ]);
    });

    it("preserves error status on earlier steps", () => {
      const steps: StepInfo[] = [
        { id: "installing", label: "Installing", status: "error" },
        { id: "verifying", label: "Verifying", status: "pending" },
        { id: "complete", label: "Complete", status: "pending" },
      ];
      const next = advanceSteps(steps, "complete");
      expect(next.map((s) => s.status)).toEqual([
        "error",
        "complete",
        "active",
      ]);
    });

    it("returns steps unchanged when targetId is unknown", () => {
      const steps = STEPS_TEMPLATE.map((s) => ({ ...s }));
      const next = advanceSteps(steps, "unknown");
      expect(next).toEqual(steps);
    });

    it("respects an explicit step order array", () => {
      const steps: StepInfo[] = [
        { id: "a", label: "A", status: "pending" },
        { id: "b", label: "B", status: "pending" },
        { id: "c", label: "C", status: "pending" },
      ];
      const next = advanceSteps(steps, "c", ["a", "b", "c"]);
      expect(next.map((s) => s.status)).toEqual([
        "complete",
        "complete",
        "active",
      ]);
    });
  });

  describe("failActiveStep", () => {
    it("marks only the active step as error", () => {
      const steps: StepInfo[] = [
        { id: "installing", label: "Installing", status: "complete" },
        { id: "verifying", label: "Verifying", status: "active" },
        { id: "complete", label: "Complete", status: "pending" },
      ];
      const next = failActiveStep(steps);
      expect(next.map((s) => s.status)).toEqual([
        "complete",
        "error",
        "pending",
      ]);
    });
  });

  describe("appendInstallLog", () => {
    it("caps install logs at 200 lines by default", () => {
      let logs: string[] = [];
      for (let i = 1; i <= INSTALL_LOG_LIMIT + 15; i++) {
        logs = appendInstallLog(logs, `line-${i}`);
      }
      expect(logs).toHaveLength(INSTALL_LOG_LIMIT);
      expect(logs[0]).toBe("line-16");
      expect(logs[logs.length - 1]).toBe(`line-${INSTALL_LOG_LIMIT + 15}`);
    });
  });
});

describe("createCliSetupStore", () => {
  interface DemoStatus {
    installed: boolean;
    authenticated: boolean;
    version: string | null;
    extraFlag: boolean;
  }

  interface DemoExtra {
    extraFlag: boolean;
    customAction: () => string;
  }

  const makeStore = () =>
    createCliSetupStore<DemoStatus, DemoExtra>({
      toolName: "Demo CLI",
      checkCommand: "check_demo_cli",
      installCommand: "install_demo_cli",
      installSteps: STEPS_TEMPLATE,
      mapCheckResult: (result) => ({
        version: result.version,
        extraFlag: result.extraFlag,
        status: result.authenticated
          ? "ready"
          : result.installed
            ? "not-authenticated"
            : "not-installed",
      }),
      extend: (_set, get) => ({
        extraFlag: false,
        customAction: () => `${get().status}:${get().extraFlag}`,
      }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps checkStatus results and extra fields", async () => {
    const useDemoStore = makeStore();
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      authenticated: true,
      version: "2.3.4",
      extraFlag: true,
    });

    await useDemoStore.getState().checkStatus();

    expect(invoke).toHaveBeenCalledWith("check_demo_cli");
    expect(useDemoStore.getState().status).toBe("ready");
    expect(useDemoStore.getState().version).toBe("2.3.4");
    expect(useDemoStore.getState().extraFlag).toBe(true);
    expect(useDemoStore.getState().customAction()).toBe("ready:true");
  });

  it("sets error status when checkStatus throws", async () => {
    const useDemoStore = makeStore();
    vi.mocked(invoke).mockRejectedValueOnce(new Error("check failed"));

    await useDemoStore.getState().checkStatus();

    expect(useDemoStore.getState().status).toBe("error");
    expect(useDemoStore.getState().error).toBe("check failed");
  });

  it("streams install logs with 200-line cap, completes steps, and unlistens", async () => {
    const useDemoStore = makeStore();
    const unlisten = vi.fn();
    let outputHandler: ((event: { payload: string }) => void) | undefined;

    vi.mocked(listen).mockImplementationOnce(async (_event, handler) => {
      outputHandler = handler as (event: { payload: string }) => void;
      return unlisten;
    });
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "install_demo_cli") {
        for (let i = 1; i <= 205; i++) {
          outputHandler?.({ payload: `out-${i}` });
        }
        return null;
      }
      if (cmd === "check_demo_cli") {
        return {
          installed: true,
          authenticated: true,
          version: "1.0.0",
          extraFlag: true,
        };
      }
      return null;
    });

    await useDemoStore.getState().install();

    expect(listen).toHaveBeenCalledWith("install-output", expect.any(Function));
    expect(invoke).toHaveBeenCalledWith("install_demo_cli");
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(useDemoStore.getState().isInstalling).toBe(false);
    expect(useDemoStore.getState().installLogs).toHaveLength(200);
    expect(useDemoStore.getState().installLogs[0]).toBe("out-6");
    expect(
      useDemoStore
        .getState()
        .installSteps.every((s) => s.status === "complete"),
    ).toBe(true);
  });

  it("fails active step and cleans up listener when install fails", async () => {
    const useDemoStore = makeStore();
    const unlisten = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(unlisten);
    vi.mocked(invoke).mockRejectedValueOnce(new Error("install boom"));

    await useDemoStore.getState().install();

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(useDemoStore.getState().isInstalling).toBe(false);
    expect(useDemoStore.getState().error).toBe("install boom");
    expect(useDemoStore.getState().installSteps[0].status).toBe("error");
  });

  it("toggles installLogsVisible", () => {
    const useDemoStore = makeStore();
    expect(useDemoStore.getState().installLogsVisible).toBe(false);
    useDemoStore.getState().toggleInstallLogs();
    expect(useDemoStore.getState().installLogsVisible).toBe(true);
    useDemoStore.getState().toggleInstallLogs();
    expect(useDemoStore.getState().installLogsVisible).toBe(false);
  });
});

describe("provider stores built with createCliSetupStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("useCursorSetupStore saves API key and refreshes status", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "save_cursor_api_key") return null;
      if (cmd === "check_cursor_cli_status") {
        return {
          installed: true,
          authenticated: true,
          binary_path: "/usr/local/bin/cursor-agent",
          version: "0.49.0",
        };
      }
      return null;
    });

    const ok = await useCursorSetupStore.getState().saveApiKey("key_123");

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith("save_cursor_api_key", {
      apiKey: "key_123",
    });
    expect(useCursorSetupStore.getState().status).toBe("ready");
    expect(useCursorSetupStore.getState().version).toBe("0.49.0");
  });

  it("useGroqSetupStore maps api_key_configured and lists models", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "check_groq_cli_status") {
        return {
          installed: true,
          binary_path: "/usr/local/bin/groq",
          version: "0.2.0",
          api_key_configured: true,
        };
      }
      if (cmd === "list_groq_models") {
        return ["llama-3.3-70b-versatile"];
      }
      return null;
    });

    await useGroqSetupStore.getState().checkStatus();
    expect(useGroqSetupStore.getState().status).toBe("ready");
    expect(useGroqSetupStore.getState().apiKeyConfigured).toBe(true);

    const models = await useGroqSetupStore.getState().listModels("gsk_test");
    expect(models).toEqual(["llama-3.3-70b-versatile"]);
  });
});
