export interface VaniTailorRequest {
  masterPath: string;
  jobDescription: string;
  targetPageBudget: number;
  strictMetrics: boolean;
  personaId?: string | null;
}

export interface VaniTailorResult {
  runId: string;
  status: "completed" | "cancelled";
  rewrittenContent: string;
  atsScore: number;
  metricsPreserved: boolean;
  phasesCompleted: number;
}

export interface VaniTailorProgressPayload {
  runId?: string;
  phase: number;
  step: string;
  percent: number;
}

export interface VaniApprovalRequiredPayload {
  approvalId: string;
  runId: string;
  prompt: string;
  options: string[];
  defaultChoice: string | null;
}

export interface VaniTailorCancelledPayload {
  runId: string;
}

export type TailoringPhase = 1 | 2 | 3 | 4;

export type TailoringSessionStatus =
  | "idle"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "cancelled"
  | "error";

export interface PhaseInfo {
  phase: TailoringPhase;
  title: string;
  description: string;
  expectedStep: string;
}

export { TAILORING_PHASES } from "./copy";
