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

export interface PhaseInfo {
  phase: TailoringPhase;
  title: string;
  description: string;
  expectedStep: string;
}

export const TAILORING_PHASES: PhaseInfo[] = [
  {
    phase: 1,
    title: "Step 1: Analyze Job Posting",
    description:
      "Identifying key skills, qualifications, and keywords from the job description",
    expectedStep: "Analyzing skills and requirements from job description",
  },
  {
    phase: 2,
    title: "Step 2: Select Experience",
    description:
      "Choosing the most relevant roles and projects to fit your page budget",
    expectedStep: "Selecting relevant experience for your page budget",
  },
  {
    phase: 3,
    title: "Step 3: Rewrite Bullets",
    description:
      "Tailoring resume bullets to the role while keeping your numbers and metrics intact",
    expectedStep: "Rewriting resume bullets while preserving metrics",
  },
  {
    phase: 4,
    title: "Step 4: Verify Accuracy",
    description:
      "Double-checking that claims, facts, and metrics match your original resume",
    expectedStep: "Verifying facts and metrics against your original resume",
  },
];
