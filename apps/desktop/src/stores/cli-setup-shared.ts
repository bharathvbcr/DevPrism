import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type SetupStatus =
  | "checking"
  | "not-installed"
  | "not-authenticated"
  | "ready"
  | "error";

export type StepStatus = "pending" | "active" | "complete" | "error";

export interface StepInfo {
  id: string;
  label: string;
  status: StepStatus;
}

export const INSTALL_LOG_LIMIT = 200;

export function createInitialSteps(
  steps: readonly StepInfo[],
  activateFirst = false,
): StepInfo[] {
  return steps.map((step, index) => ({
    ...step,
    status: activateFirst
      ? ((index === 0 ? "active" : "pending") as StepStatus)
      : step.status,
  }));
}

export function advanceSteps(
  steps: readonly StepInfo[],
  targetId: string,
  order: readonly string[],
): StepInfo[] {
  const targetIdx = order.indexOf(targetId);
  return steps.map((step) => {
    const thisIdx = order.indexOf(step.id);
    if (thisIdx < targetIdx && step.status !== "error") {
      return { ...step, status: "complete" as const };
    }
    if (step.id === targetId) {
      return { ...step, status: "active" as const };
    }
    return step;
  });
}

export function failActiveStep(steps: readonly StepInfo[]): StepInfo[] {
  return steps.map((step) =>
    step.status === "active" ? { ...step, status: "error" as const } : step,
  );
}

export function completeAllSteps(steps: readonly StepInfo[]): StepInfo[] {
  return steps.map((step) => ({
    ...step,
    status: "complete" as const,
  }));
}

export function appendInstallLog(
  logs: readonly string[],
  line: string,
  maxLines = INSTALL_LOG_LIMIT,
): string[] {
  return [...logs, line].slice(-maxLines);
}

export interface CliInstallStateSlice {
  isInstalling: boolean;
  error: string | null;
  installSteps: StepInfo[];
  installLogs: string[];
  installLogsVisible: boolean;
  checkStatus: () => Promise<void>;
  install: () => Promise<void>;
  toggleInstallLogs: () => void;
  _appendInstallLog: (line: string) => void;
  _advanceInstallStep: (stepId: string) => void;
  _failCurrentStep: (error: string) => void;
  _finishInstall: (success: boolean) => void;
}

export type CliInstallActions = Pick<
  CliInstallStateSlice,
  | "install"
  | "toggleInstallLogs"
  | "_appendInstallLog"
  | "_advanceInstallStep"
  | "_failCurrentStep"
  | "_finishInstall"
>;

export interface CreateCliInstallActionsOptions {
  installCommand: string;
  installSteps: readonly StepInfo[];
  stepOrder: readonly string[];
}

export function createCliInstallActions<T extends CliInstallStateSlice>(
  set: (partial: Partial<T> | ((state: T) => Partial<T>)) => void,
  get: () => T,
  options: CreateCliInstallActionsOptions,
): CliInstallActions {
  const { installCommand, installSteps, stepOrder } = options;
  const setSlice = (
    partial:
      | Partial<CliInstallStateSlice>
      | ((state: CliInstallStateSlice) => Partial<CliInstallStateSlice>),
  ) => {
    set(partial as unknown as Partial<T> | ((state: T) => Partial<T>));
  };

  return {
    install: async () => {
      setSlice({
        isInstalling: true,
        error: null,
        installLogs: [],
        installSteps: createInitialSteps(installSteps),
      });
      get()._advanceInstallStep("installing");

      let unlisten: UnlistenFn | undefined;
      try {
        unlisten = await listen<string>("install-output", (event) => {
          get()._appendInstallLog(event.payload);
        });
        await invoke(installCommand);
        get()._advanceInstallStep("verifying");
        await get().checkStatus();
        get()._finishInstall(true);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        get()._failCurrentStep(message);
        get()._finishInstall(false);
      } finally {
        unlisten?.();
      }
    },

    toggleInstallLogs: () =>
      setSlice((s) => ({
        installLogsVisible: !s.installLogsVisible,
      })),

    _appendInstallLog: (line) =>
      setSlice((s) => ({
        installLogs: appendInstallLog(s.installLogs, line),
      })),

    _advanceInstallStep: (stepId) =>
      setSlice((s) => ({
        installSteps: advanceSteps(s.installSteps, stepId, stepOrder),
      })),

    _failCurrentStep: (error) =>
      setSlice((s) => ({
        error,
        installSteps: failActiveStep(s.installSteps),
      })),

    _finishInstall: (success) => {
      if (success) {
        setSlice((s) => ({
          isInstalling: false,
          installSteps: completeAllSteps(s.installSteps),
        }));
        void get().checkStatus();
      } else {
        setSlice({ isInstalling: false });
      }
    },
  };
}
