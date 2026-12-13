import { useCallback, useEffect, useReducer, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { toast } from "sonner";
import { TAILORING_STUDIO_COPY } from "./copy";
import type {
  TailoringSessionStatus,
  VaniApprovalRequiredPayload,
  VaniTailorCancelledPayload,
  VaniTailorProgressPayload,
  VaniTailorRequest,
  VaniTailorResult,
} from "./types";

export interface TailoringSessionState {
  status: TailoringSessionStatus;
  runId: string | null;
  currentPhase: number;
  progressPercent: number;
  stepDescription: string;
  elapsedSeconds: number;
  pendingApproval: VaniApprovalRequiredPayload | null;
  result: VaniTailorResult | null;
  runError: string | null;
  approvalError: string | null;
  cancelling: boolean;
  cancelRequested: boolean;
  backendCancelDispatched: boolean;
}

export const INITIAL_TAILORING_SESSION_STATE: TailoringSessionState = {
  status: "idle",
  runId: null,
  currentPhase: 1,
  progressPercent: 0,
  stepDescription: "",
  elapsedSeconds: 0,
  pendingApproval: null,
  result: null,
  runError: null,
  approvalError: null,
  cancelling: false,
  cancelRequested: false,
  backendCancelDispatched: false,
};

type ProgressPayloadWithSnakeRunId = VaniTailorProgressPayload & {
  run_id?: string;
};

type ApprovalPayloadWithSnakeRunId = VaniApprovalRequiredPayload & {
  run_id?: string;
};

export type TailoringSessionAction =
  | { type: "START_RUN"; masterContent: string }
  | { type: "PROGRESS_RECEIVED"; payload: ProgressPayloadWithSnakeRunId }
  | { type: "APPROVAL_REQUIRED"; payload: ApprovalPayloadWithSnakeRunId }
  | { type: "APPROVAL_RESOLVED" }
  | { type: "APPROVAL_FAILED"; error: string }
  | { type: "RUN_COMPLETED"; result: VaniTailorResult }
  | { type: "RUN_FAILED"; error: string }
  | { type: "CANCEL_REQUESTED" }
  | { type: "BACKEND_CANCEL_DISPATCHED" }
  | { type: "CANCEL_SETTLED" }
  | { type: "BACKEND_CANCELLED" }
  | { type: "TICK_ELAPSED" }
  | { type: "RESET" };

export function isActiveTailoringStatus(
  status: TailoringSessionStatus,
): boolean {
  return status === "running" || status === "awaiting_approval";
}

function extractIncomingRunId(payload: {
  runId?: string;
  run_id?: string;
}): string | null {
  return payload.runId || payload.run_id || null;
}

export function tailoringSessionReducer(
  state: TailoringSessionState,
  action: TailoringSessionAction,
): TailoringSessionState {
  switch (action.type) {
    case "START_RUN": {
      if (!action.masterContent.trim()) {
        return {
          ...INITIAL_TAILORING_SESSION_STATE,
          status: "error",
          runError: TAILORING_STUDIO_COPY.errors.emptyMasterContent,
        };
      }
      return {
        ...INITIAL_TAILORING_SESSION_STATE,
        status: "running",
        currentPhase: 1,
        progressPercent: 0.1,
        stepDescription: TAILORING_STUDIO_COPY.progress.initializing,
      };
    }

    case "PROGRESS_RECEIVED": {
      const incomingRunId = extractIncomingRunId(action.payload);
      const nextRunId = incomingRunId || state.runId;

      if (state.cancelRequested || state.status === "cancelled") {
        if (nextRunId === state.runId) {
          return state;
        }
        return {
          ...state,
          runId: nextRunId,
        };
      }

      return {
        ...state,
        runId: nextRunId,
        currentPhase: action.payload.phase || state.currentPhase,
        progressPercent:
          typeof action.payload.percent === "number"
            ? action.payload.percent
            : state.progressPercent,
        stepDescription: action.payload.step || state.stepDescription,
      };
    }

    case "APPROVAL_REQUIRED": {
      const incomingRunId = extractIncomingRunId(action.payload);
      const nextRunId = incomingRunId || state.runId;

      if (state.cancelRequested || state.status === "cancelled") {
        if (nextRunId === state.runId) {
          return state;
        }
        return {
          ...state,
          runId: nextRunId,
        };
      }

      return {
        ...state,
        status: "awaiting_approval",
        runId: nextRunId,
        pendingApproval: action.payload,
        approvalError: null,
      };
    }

    case "APPROVAL_RESOLVED": {
      if (state.cancelRequested || state.status === "cancelled") {
        return {
          ...state,
          pendingApproval: null,
          approvalError: null,
        };
      }

      return {
        ...state,
        status: "running",
        pendingApproval: null,
        approvalError: null,
      };
    }

    case "APPROVAL_FAILED": {
      if (state.cancelRequested || state.status === "cancelled") {
        return state;
      }

      return {
        ...state,
        status: "awaiting_approval",
        approvalError:
          action.error.trim() || TAILORING_STUDIO_COPY.errors.unknownError,
      };
    }

    case "RUN_COMPLETED": {
      if (state.cancelRequested || state.status === "cancelled") {
        return state;
      }

      if (action.result.status === "cancelled") {
        return {
          ...state,
          status: "cancelled",
          cancelRequested: true,
          cancelling: false,
          pendingApproval: null,
          approvalError: null,
        };
      }

      if (!action.result.rewrittenContent?.trim()) {
        return {
          ...state,
          status: "error",
          result: null,
          runError: TAILORING_STUDIO_COPY.errors.emptyRewrittenContent,
          pendingApproval: null,
          approvalError: null,
          cancelling: false,
        };
      }

      return {
        ...state,
        status: "completed",
        runId: action.result.runId || state.runId,
        result: action.result,
        currentPhase: 4,
        progressPercent: 1.0,
        pendingApproval: null,
        approvalError: null,
        runError: null,
        cancelling: false,
      };
    }

    case "RUN_FAILED": {
      if (state.cancelRequested || state.status === "cancelled") {
        return state;
      }

      return {
        ...state,
        status: "error",
        runError:
          action.error.trim() || TAILORING_STUDIO_COPY.errors.unknownError,
        pendingApproval: null,
        approvalError: null,
        cancelling: false,
      };
    }

    case "CANCEL_REQUESTED": {
      if (!isActiveTailoringStatus(state.status) && !state.runId) {
        return state;
      }

      return {
        ...state,
        status: "cancelled",
        cancelRequested: true,
        cancelling: true,
        pendingApproval: null,
        approvalError: null,
      };
    }

    case "BACKEND_CANCEL_DISPATCHED": {
      if (state.backendCancelDispatched) {
        return state;
      }
      return {
        ...state,
        backendCancelDispatched: true,
      };
    }

    case "CANCEL_SETTLED": {
      if (!state.cancelling) {
        return state;
      }
      return {
        ...state,
        cancelling: false,
      };
    }

    case "BACKEND_CANCELLED": {
      return {
        ...state,
        status: "cancelled",
        cancelRequested: true,
        cancelling: false,
        pendingApproval: null,
        approvalError: null,
      };
    }

    case "TICK_ELAPSED": {
      if (!isActiveTailoringStatus(state.status)) {
        return state;
      }
      return {
        ...state,
        elapsedSeconds: state.elapsedSeconds + 1,
      };
    }

    case "RESET": {
      return INITIAL_TAILORING_SESSION_STATE;
    }
  }
}

interface UseTailoringSessionOptions {
  open: boolean;
}

export function useTailoringSession({ open }: UseTailoringSessionOptions) {
  const [state, dispatch] = useReducer(
    tailoringSessionReducer,
    INITIAL_TAILORING_SESSION_STATE,
  );

  // Synchronous mirrors for async event callbacks, rapid clicks, and unmount cleanup
  const stateRef = useRef(state);
  stateRef.current = state;
  const cancelRequestedRef = useRef(false);
  const backendCancelDispatchedRef = useRef(false);
  const runIdRef = useRef<string | null>(null);

  const isActive = isActiveTailoringStatus(state.status);

  const dispatchDeferredCancelIfNeeded = useCallback(
    (incomingRunId: string) => {
      runIdRef.current = incomingRunId;
      if (cancelRequestedRef.current && !backendCancelDispatchedRef.current) {
        backendCancelDispatchedRef.current = true;
        dispatch({ type: "BACKEND_CANCEL_DISPATCHED" });
        invoke("manvi_cancel_run", { runId: incomingRunId }).catch(() => {});
      }
    },
    [],
  );

  // Elapsed timer while run is active (running or awaiting_approval)
  useEffect(() => {
    if (!isActive) return;

    const timer = setInterval(() => {
      dispatch({ type: "TICK_ELAPSED" });
    }, 1000);

    return () => {
      clearInterval(timer);
    };
  }, [isActive]);

  // Cancel backend run on unmount if active to prevent orphaned processes
  useEffect(() => {
    return () => {
      const current = stateRef.current;
      const activeRunId = runIdRef.current || current.runId;
      if (
        isActiveTailoringStatus(current.status) &&
        activeRunId &&
        !backendCancelDispatchedRef.current
      ) {
        backendCancelDispatchedRef.current = true;
        invoke("manvi_cancel_run", { runId: activeRunId }).catch(() => {});
      }
    };
  }, []);

  // Keep Tauri event listeners attached while modal is open or a run is active
  const shouldListen =
    open ||
    isActive ||
    (state.cancelRequested && !state.backendCancelDispatched);

  useEffect(() => {
    if (!shouldListen) return;

    let active = true;
    const cleanups: UnlistenFn[] = [];

    listen<ProgressPayloadWithSnakeRunId>("vani://tailor-progress", (event) => {
      const payload = event.payload;
      if (!payload) return;
      const incomingRunId = extractIncomingRunId(payload);
      if (incomingRunId) {
        dispatchDeferredCancelIfNeeded(incomingRunId);
      }
      dispatch({ type: "PROGRESS_RECEIVED", payload });
    }).then((un) => {
      if (active) {
        cleanups.push(un);
      } else {
        un();
      }
    });

    listen<ApprovalPayloadWithSnakeRunId>(
      "vani://approval-required",
      (event) => {
        const payload = event.payload;
        if (!payload) return;
        const incomingRunId = extractIncomingRunId(payload);
        if (incomingRunId) {
          dispatchDeferredCancelIfNeeded(incomingRunId);
        }
        dispatch({ type: "APPROVAL_REQUIRED", payload });
      },
    ).then((un) => {
      if (active) {
        cleanups.push(un);
      } else {
        un();
      }
    });

    listen<VaniTailorCancelledPayload>("vani://tailor-cancelled", () => {
      cancelRequestedRef.current = true;
      dispatch({ type: "BACKEND_CANCELLED" });
    }).then((un) => {
      if (active) {
        cleanups.push(un);
      } else {
        un();
      }
    });

    return () => {
      active = false;
      for (const un of cleanups) {
        un();
      }
      cleanups.length = 0;
    };
  }, [shouldListen, dispatchDeferredCancelIfNeeded]);

  const startRun = useCallback(
    async (request: VaniTailorRequest, masterContent: string) => {
      const trimmedJd = request.jobDescription.trim();
      if (!trimmedJd) {
        toast.error(TAILORING_STUDIO_COPY.toasts.emptyJobDescription);
        return false;
      }

      if (!masterContent.trim()) {
        toast.error(TAILORING_STUDIO_COPY.toasts.emptyMasterContent);
        dispatch({ type: "START_RUN", masterContent });
        return false;
      }

      cancelRequestedRef.current = false;
      backendCancelDispatchedRef.current = false;
      runIdRef.current = null;
      dispatch({ type: "START_RUN", masterContent });

      try {
        const res = await invoke<VaniTailorResult>("manvi_tailor_resume", {
          request: {
            ...request,
            jobDescription: trimmedJd,
          },
        });

        if (cancelRequestedRef.current) {
          return false;
        }

        if (res.status !== "cancelled" && !res.rewrittenContent?.trim()) {
          toast.error(TAILORING_STUDIO_COPY.toasts.emptyRewrittenContent);
        }

        dispatch({ type: "RUN_COMPLETED", result: res });
        return (
          res.status !== "cancelled" && Boolean(res.rewrittenContent?.trim())
        );
      } catch (err) {
        if (cancelRequestedRef.current) {
          return false;
        }
        const message = err instanceof Error ? err.message : String(err || "");
        const resolvedMessage =
          message.trim() || TAILORING_STUDIO_COPY.errors.unknownError;
        dispatch({ type: "RUN_FAILED", error: resolvedMessage });
        toast.error(
          TAILORING_STUDIO_COPY.toasts.tailoringFailed(resolvedMessage),
        );
        return false;
      }
    },
    [],
  );

  const approveAction = useCallback(
    async (
      approvalId: string,
      chosen: string,
      writeIn?: string,
      reason?: string,
    ) => {
      try {
        await invoke("manvi_approve_action", {
          approvalId,
          allow: true,
          chosen: chosen || null,
          writeIn: writeIn || null,
          reason: reason || null,
        });
        dispatch({ type: "APPROVAL_RESOLVED" });
        toast.success(TAILORING_STUDIO_COPY.toasts.approvalApplied);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err || "");
        const resolvedMessage =
          message.trim() || TAILORING_STUDIO_COPY.errors.unknownError;
        dispatch({ type: "APPROVAL_FAILED", error: resolvedMessage });
        toast.error(
          TAILORING_STUDIO_COPY.toasts.approvalSubmitFailed(resolvedMessage),
        );
      }
    },
    [],
  );

  const rejectAction = useCallback(
    async (approvalId: string, reason?: string) => {
      try {
        await invoke("manvi_approve_action", {
          approvalId,
          allow: false,
          reason: reason || TAILORING_STUDIO_COPY.approval.defaultRejectReason,
        });
        dispatch({ type: "APPROVAL_RESOLVED" });
        toast.info(TAILORING_STUDIO_COPY.toasts.approvalRejected);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err || "");
        const resolvedMessage =
          message.trim() || TAILORING_STUDIO_COPY.errors.unknownError;
        dispatch({ type: "APPROVAL_FAILED", error: resolvedMessage });
        toast.error(
          TAILORING_STUDIO_COPY.toasts.approvalRejectFailed(resolvedMessage),
        );
      }
    },
    [],
  );

  const cancelRun = useCallback(async () => {
    const current = stateRef.current;
    const activeRunId =
      runIdRef.current ||
      current.runId ||
      current.pendingApproval?.runId ||
      null;

    if (!activeRunId && !isActiveTailoringStatus(current.status)) {
      return;
    }

    cancelRequestedRef.current = true;
    dispatch({ type: "CANCEL_REQUESTED" });

    try {
      if (activeRunId && !backendCancelDispatchedRef.current) {
        backendCancelDispatchedRef.current = true;
        dispatch({ type: "BACKEND_CANCEL_DISPATCHED" });
        await invoke("manvi_cancel_run", { runId: activeRunId });
      }
      toast.info(TAILORING_STUDIO_COPY.toasts.runCancelled);
    } catch {
      // Status is already cancelled; child process cleanup is handled by backend
    } finally {
      dispatch({ type: "CANCEL_SETTLED" });
    }
  }, []);

  const reset = useCallback(() => {
    cancelRequestedRef.current = false;
    backendCancelDispatchedRef.current = false;
    runIdRef.current = null;
    dispatch({ type: "RESET" });
  }, []);

  return {
    state,
    isActive,
    startRun,
    approveAction,
    rejectAction,
    cancelRun,
    reset,
  };
}
