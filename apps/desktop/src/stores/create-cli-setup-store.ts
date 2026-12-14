import { create, type StoreApi, type UseBoundStore } from "zustand";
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

export function advanceSteps(
  steps: StepInfo[],
  targetId: string,
  order: readonly string[] = steps.map((s) => s.id),
): StepInfo[] {
  const targetIdx = order.indexOf(targetId);
  if (targetIdx < 0) return steps;
  return steps.map((step) => {
    const thisIdx = order.indexOf(step.id);
    if (thisIdx >= 0 && thisIdx < targetIdx && step.status !== "error") {
      return { ...step, status: "complete" as const };
    }
    if (step.id === targetId) {
      return { ...step, status: "active" as const };
    }
    return step;
  });
}

export function failActiveStep(steps: StepInfo[]): StepInfo[] {
  return steps.map((step) =>
    step.status === "active" ? { ...step, status: "error" as const } : step,
  );
}

export function appendInstallLog(
  logs: string[],
  line: string,
  maxLines = INSTALL_LOG_LIMIT,
): string[] {
  return [...logs, line].slice(-maxLines);
}

export interface CliSetupBaseState {
  status: SetupStatus;
  isInstalling: boolean;
  error: string | null;
  version: string | null;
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

export interface CliSetupStoreConfig<
  TCheckResult,
  TExtra extends object = Record<string, never>,
> {
  checkCommand: string;
  installCommand: string;
  installSteps: readonly StepInfo[];
  mapCheckResult: (
    result: TCheckResult,
  ) => { status: SetupStatus; version: string | null } & Partial<TExtra>;
  extend?: (
    set: StoreApi<CliSetupBaseState & TExtra>["setState"],
    get: StoreApi<CliSetupBaseState & TExtra>["getState"],
  ) => TExtra;
}

export function createCliSetupStore<
  TCheckResult,
  TExtra extends object = Record<string, never>,
>(
  config: CliSetupStoreConfig<TCheckResult, TExtra>,
): UseBoundStore<StoreApi<CliSetupBaseState & TExtra>> {
  type FullState = CliSetupBaseState & TExtra;
  const stepOrder = config.installSteps.map((step) => step.id);

  return create<FullState>((set, get) => {
    const baseState: CliSetupBaseState = {
      status: "checking",
      isInstalling: false,
      error: null,
      version: null,
      installSteps: config.installSteps.map((step) => ({ ...step })),
      installLogs: [],
      installLogsVisible: false,

      checkStatus: async () => {
        set({ status: "checking", error: null } as Partial<FullState>);
        try {
          const result = await invoke<TCheckResult>(config.checkCommand);
          set(config.mapCheckResult(result) as Partial<FullState>);
        } catch (err: unknown) {
          set({
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          } as Partial<FullState>);
        }
      },

      install: async () => {
        set({
          isInstalling: true,
          error: null,
          installLogs: [],
          installSteps: config.installSteps.map((step) => ({ ...step })),
        } as Partial<FullState>);
        if (stepOrder[0]) {
          get()._advanceInstallStep(stepOrder[0]);
        }

        let unlisten: UnlistenFn | undefined;
        try {
          unlisten = await listen<string>("install-output", (event) => {
            get()._appendInstallLog(event.payload);
          });
          await invoke(config.installCommand);
          if (stepOrder[1]) {
            get()._advanceInstallStep(stepOrder[1]);
          }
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
        set(
          (state) =>
            ({
              installLogsVisible: !state.installLogsVisible,
            }) as Partial<FullState>,
        ),

      _appendInstallLog: (line) =>
        set(
          (state) =>
            ({
              installLogs: appendInstallLog(state.installLogs, line),
            }) as Partial<FullState>,
        ),

      _advanceInstallStep: (stepId) =>
        set(
          (state) =>
            ({
              installSteps: advanceSteps(state.installSteps, stepId, stepOrder),
            }) as Partial<FullState>,
        ),

      _failCurrentStep: (error) =>
        set(
          (state) =>
            ({
              error,
              installSteps: failActiveStep(state.installSteps),
            }) as Partial<FullState>,
        ),

      _finishInstall: (success) => {
        if (success) {
          set(
            (state) =>
              ({
                isInstalling: false,
                installSteps: state.installSteps.map((step) => ({
                  ...step,
                  status: "complete" as const,
                })),
              }) as Partial<FullState>,
          );
          void get().checkStatus();
        } else {
          set({ isInstalling: false } as Partial<FullState>);
        }
      },
    };

    const extraState = config.extend ? config.extend(set, get) : ({} as TExtra);
    return {
      ...baseState,
      ...extraState,
    };
  });
}
