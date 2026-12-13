import { describe, expect, it } from "vitest";
import {
  INITIAL_TAILORING_SESSION_STATE,
  isActiveTailoringStatus,
  tailoringSessionReducer,
} from "@/components/workspace/tailoring-studio/use-tailoring-session";
import { TAILORING_STUDIO_COPY } from "@/components/workspace/tailoring-studio/copy";
import type {
  VaniApprovalRequiredPayload,
  VaniTailorResult,
} from "@/components/workspace/tailoring-studio/types";

const sampleApproval: VaniApprovalRequiredPayload = {
  runId: "run-123",
  approvalId: "appr-1",
  prompt: "Choose the strongest metric framing:",
  options: ["Option A", "Option B"],
  defaultChoice: "Option A",
};

const sampleResult: VaniTailorResult = {
  runId: "run-123",
  status: "completed",
  rewrittenContent: "= Tailored Resume\n- Delivered 99.99% uptime",
  atsScore: 95,
  metricsPreserved: true,
  phasesCompleted: 4,
};

describe("tailoringSessionReducer", () => {
  it("transitions idle -> running -> awaiting_approval -> running -> completed", () => {
    const running = tailoringSessionReducer(INITIAL_TAILORING_SESSION_STATE, {
      type: "START_RUN",
      masterContent: "= Master Resume\n- Built systems",
    });
    expect(running.status).toBe("running");
    expect(running.currentPhase).toBe(1);
    expect(running.progressPercent).toBe(0.1);
    expect(running.runError).toBeNull();
    expect(isActiveTailoringStatus(running.status)).toBe(true);

    const progressed = tailoringSessionReducer(running, {
      type: "PROGRESS_RECEIVED",
      payload: {
        runId: "run-123",
        phase: 2,
        percent: 0.45,
        step: "Selecting experience",
      },
    });
    expect(progressed.runId).toBe("run-123");
    expect(progressed.currentPhase).toBe(2);
    expect(progressed.progressPercent).toBe(0.45);
    expect(progressed.stepDescription).toBe("Selecting experience");

    const awaiting = tailoringSessionReducer(progressed, {
      type: "APPROVAL_REQUIRED",
      payload: sampleApproval,
    });
    expect(awaiting.status).toBe("awaiting_approval");
    expect(awaiting.pendingApproval).toEqual(sampleApproval);
    expect(awaiting.approvalError).toBeNull();
    expect(isActiveTailoringStatus(awaiting.status)).toBe(true);

    const ticked = tailoringSessionReducer(awaiting, { type: "TICK_ELAPSED" });
    expect(ticked.elapsedSeconds).toBe(1);

    const resumed = tailoringSessionReducer(ticked, {
      type: "APPROVAL_RESOLVED",
    });
    expect(resumed.status).toBe("running");
    expect(resumed.pendingApproval).toBeNull();
    expect(resumed.approvalError).toBeNull();

    const completed = tailoringSessionReducer(resumed, {
      type: "RUN_COMPLETED",
      result: sampleResult,
    });
    expect(completed.status).toBe("completed");
    expect(completed.result).toEqual(sampleResult);
    expect(completed.currentPhase).toBe(4);
    expect(completed.progressPercent).toBe(1.0);
    expect(isActiveTailoringStatus(completed.status)).toBe(false);
  });

  it("handles approval submission failure recovery and cancellation from awaiting_approval", () => {
    const running = tailoringSessionReducer(INITIAL_TAILORING_SESSION_STATE, {
      type: "START_RUN",
      masterContent: "= Master Resume",
    });
    const awaiting = tailoringSessionReducer(running, {
      type: "APPROVAL_REQUIRED",
      payload: sampleApproval,
    });

    // Approval submission fails: stay in awaiting_approval with inline error and preserved payload
    const failedApproval = tailoringSessionReducer(awaiting, {
      type: "APPROVAL_FAILED",
      error: "IPC pipe closed",
    });
    expect(failedApproval.status).toBe("awaiting_approval");
    expect(failedApproval.pendingApproval).toEqual(sampleApproval);
    expect(failedApproval.approvalError).toBe("IPC pipe closed");

    // Retrying and succeeding clears approvalError and resumes running
    const recovered = tailoringSessionReducer(failedApproval, {
      type: "APPROVAL_RESOLVED",
    });
    expect(recovered.status).toBe("running");
    expect(recovered.pendingApproval).toBeNull();
    expect(recovered.approvalError).toBeNull();

    // Cancelling from awaiting_approval after failure clears modal and enters cancelled
    const cancelled = tailoringSessionReducer(failedApproval, {
      type: "CANCEL_REQUESTED",
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelRequested).toBe(true);
    expect(cancelled.cancelling).toBe(true);
    expect(cancelled.pendingApproval).toBeNull();
    expect(cancelled.approvalError).toBeNull();

    const settled = tailoringSessionReducer(cancelled, {
      type: "CANCEL_SETTLED",
    });
    expect(settled.cancelling).toBe(false);
  });

  it("supports deferred cancellation before runId arrives and prevents status revival", () => {
    const running = tailoringSessionReducer(INITIAL_TAILORING_SESSION_STATE, {
      type: "START_RUN",
      masterContent: "= Master Resume",
    });
    expect(running.runId).toBeNull();

    // User cancels before runId arrives
    const cancelling = tailoringSessionReducer(running, {
      type: "CANCEL_REQUESTED",
    });
    expect(cancelling.status).toBe("cancelled");
    expect(cancelling.cancelRequested).toBe(true);
    expect(cancelling.runId).toBeNull();

    // Late progress arrives with snake_case run_id: capture runId but suppress phase/progress updates
    const withRunId = tailoringSessionReducer(cancelling, {
      type: "PROGRESS_RECEIVED",
      payload: {
        run_id: "run-deferred-42",
        phase: 3,
        percent: 0.7,
        step: "Should be suppressed",
      },
    });
    expect(withRunId.runId).toBe("run-deferred-42");
    expect(withRunId.currentPhase).toBe(1);
    expect(withRunId.progressPercent).toBe(0.1);

    const dispatched = tailoringSessionReducer(withRunId, {
      type: "BACKEND_CANCEL_DISPATCHED",
    });
    expect(dispatched.backendCancelDispatched).toBe(true);

    // Late approval event must be suppressed
    const afterApproval = tailoringSessionReducer(dispatched, {
      type: "APPROVAL_REQUIRED",
      payload: sampleApproval,
    });
    expect(afterApproval.status).toBe("cancelled");
    expect(afterApproval.pendingApproval).toBeNull();

    // Late completion must NOT revive status to completed
    const afterComplete = tailoringSessionReducer(afterApproval, {
      type: "RUN_COMPLETED",
      result: sampleResult,
    });
    expect(afterComplete.status).toBe("cancelled");
    expect(afterComplete.result).toBeNull();

    // Late error from killed subprocess must NOT overwrite cancelled
    const afterError = tailoringSessionReducer(afterComplete, {
      type: "RUN_FAILED",
      error: "SIGKILL",
    });
    expect(afterError.status).toBe("cancelled");
    expect(afterError.runError).toBeNull();
  });

  it("rejects empty or whitespace-only masterContent on START_RUN", () => {
    const emptyState = tailoringSessionReducer(
      INITIAL_TAILORING_SESSION_STATE,
      {
        type: "START_RUN",
        masterContent: "   \n\t  ",
      },
    );
    expect(emptyState.status).toBe("error");
    expect(emptyState.runError).toBe(
      TAILORING_STUDIO_COPY.errors.emptyMasterContent,
    );
  });

  it("rejects empty or whitespace-only rewrittenContent on RUN_COMPLETED", () => {
    const running = tailoringSessionReducer(INITIAL_TAILORING_SESSION_STATE, {
      type: "START_RUN",
      masterContent: "= Master Resume",
    });

    const emptyResultState = tailoringSessionReducer(running, {
      type: "RUN_COMPLETED",
      result: {
        ...sampleResult,
        rewrittenContent: "   ",
      },
    });
    expect(emptyResultState.status).toBe("error");
    expect(emptyResultState.result).toBeNull();
    expect(emptyResultState.runError).toBe(
      TAILORING_STUDIO_COPY.errors.emptyRewrittenContent,
    );
  });

  it("captures run failure reason and resets cleanly to idle", () => {
    const running = tailoringSessionReducer(INITIAL_TAILORING_SESSION_STATE, {
      type: "START_RUN",
      masterContent: "= Master Resume",
    });

    const errored = tailoringSessionReducer(running, {
      type: "RUN_FAILED",
      error: "Model rate limit exceeded",
    });
    expect(errored.status).toBe("error");
    expect(errored.runError).toBe("Model rate limit exceeded");

    const resetState = tailoringSessionReducer(errored, { type: "RESET" });
    expect(resetState).toEqual(INITIAL_TAILORING_SESSION_STATE);
  });

  it("handles BACKEND_CANCELLED event and cancelled result payload", () => {
    const running = tailoringSessionReducer(INITIAL_TAILORING_SESSION_STATE, {
      type: "START_RUN",
      masterContent: "= Master Resume",
    });

    const backendCancelled = tailoringSessionReducer(running, {
      type: "BACKEND_CANCELLED",
    });
    expect(backendCancelled.status).toBe("cancelled");
    expect(backendCancelled.cancelRequested).toBe(true);
    expect(backendCancelled.cancelling).toBe(false);

    const resultCancelled = tailoringSessionReducer(running, {
      type: "RUN_COMPLETED",
      result: {
        ...sampleResult,
        status: "cancelled",
        rewrittenContent: "",
      },
    });
    expect(resultCancelled.status).toBe("cancelled");
    expect(resultCancelled.result).toBeNull();
  });
});
