import type { PhaseInfo } from "./types";

export const TAILORING_PHASES: PhaseInfo[] = [
  {
    phase: 1,
    title: "Step 1: Analyze Job Posting",
    description:
      "Identifying key skills, qualifications, and priorities from the job description",
    expectedStep: "Reading the job description and identifying top priorities",
  },
  {
    phase: 2,
    title: "Step 2: Select Experience",
    description:
      "Choosing your most relevant experience to fit your target page length",
    expectedStep: "Selecting the strongest experience for your target length",
  },
  {
    phase: 3,
    title: "Step 3: Tailor Bullet Points",
    description:
      "Rewriting bullet points for the role while keeping your measurable results accurate",
    expectedStep:
      "Rewriting bullet points while preserving your measurable results",
  },
  {
    phase: 4,
    title: "Step 4: Verify Accuracy",
    description:
      "Double-checking that every claim and metric matches your original resume",
    expectedStep:
      "Reviewing the tailored resume against your original experience",
  },
];

export const TAILORING_STUDIO_COPY = {
  modal: {
    title: "Resume Tailoring Studio",
    description: "Interactive tailoring studio for resumes",
    sectionTitle: "Target Position & Profile",
    variantNameLabel: "Variant Name",
    variantNamePlaceholder: "e.g. Datadog - Staff SRE",
    targetCompanyLabel: "Target Company",
    targetCompanyPlaceholder: "e.g. Datadog, Stripe",
    targetRoleLabel: "Target Role",
    targetRolePlaceholder: "e.g. Staff Infrastructure Engineer",
    seniorityLabel: "Seniority Level",
    seniorityPlaceholder: "Seniority",
    careerFocusLabel: "Career Focus",
    careerFocusPlaceholder: "Career Focus",
    pageBudgetLabel: "Page Budget",
    pageBudgetPlaceholder: "Page Budget",
    strictMetricsLabel: "Strict Metric Preservation",
    jobDescriptionLabel: "Target Job Description *",
    jobDescriptionPlaceholder:
      "Paste the full job posting responsibilities, qualifications, and requirements...",
    cancelButton: "Cancel",
    launchButton: "Launch Tailoring Run",
    defaultVariantFallbackName: "Tailored Variant",
    confirmCloseTitle: "Cancel Active Tailoring Run?",
    confirmCloseDescription:
      "A tailoring run is currently in progress. Closing now will stop the run and discard in-progress results.",
    confirmCloseCancelLabel: "Keep Running",
    confirmCloseConfirmLabel: "Cancel Run & Close",
  },
  progress: {
    heading: "Tailoring Progress",
    initializing: "Preparing your resume for tailoring...",
    awaitingApproval: "Waiting for your decision to continue...",
    cancelRunButton: "Cancel Run",
    cancellingButton: "Cancelling...",
    cancelledNotice: "Tailoring run was cancelled. No files were modified.",
    configureNewRunButton: "Configure New Run",
    errorHeading: "Tailoring could not be completed.",
    retryRunButton: "Retry Run",
    backToFormButton: "Back to Form",
  },
  approval: {
    title: "Review Required",
    optionsLabel: "Proposed Options",
    writeInLabel: "Write-in Override (Optional)",
    writeInPlaceholder: "Custom bullet phrasing or modification...",
    reasonLabel: "Decision Reason (Optional)",
    reasonPlaceholder:
      "e.g. Aligns better with role's primary latency objective",
    rejectButton: "Use Default Instead",
    approveButton: "Approve & Continue",
    submittingButton: "Submitting...",
    cancelRunButton: "Cancel Run",
    defaultRejectReason: "User chose the default option instead",
    errorGuidance:
      "Your decision could not be submitted. You can try again or cancel the run.",
  },
  diffReview: {
    atsMatchLabel: (score: number) => `${score}% ATS Match`,
    atsMatchSubtitle: "(Job Match Score)",
    metricsPreservedLabel: "All Metrics Preserved",
    metricsChangedWarning: "Review Changed Numbers",
    stepsCompletedLabel: (count: number) =>
      `(${count} ${count === 1 ? "step" : "steps"})`,
    unifiedDiffButton: "Unified Diff",
    sideBySideButton: "Side-by-Side",
    originalResumeHeader: "Original Resume",
    tailoredResumeHeader: "Tailored Resume",
    discardButton: "Discard / Edit Prompt",
    acceptButton: "Accept & Open in Editor",
    acceptingButton: "Opening in Editor...",
  },
  toasts: {
    emptyJobDescription: "Job description cannot be empty.",
    emptyMasterContent:
      "Your master resume is empty. Add content to your main resume file before tailoring.",
    emptyRewrittenContent:
      "Tailoring returned empty resume content. Your files were not modified.",
    tailoringFailed: (reason: string) => `Tailoring failed: ${reason}`,
    approvalApplied: "Choice applied. Continuing tailoring...",
    approvalSubmitFailed: (reason: string) =>
      `Could not submit your choice: ${reason}`,
    approvalRejected: "Suggestion skipped. Using the default option instead.",
    approvalRejectFailed: (reason: string) =>
      `Could not skip this suggestion: ${reason}`,
    runCancelled: "Tailoring run was cancelled. No files were modified.",
    variantAccepted: "Tailored variant accepted and opened in editor!",
    variantAcceptFailed: (reason: string) =>
      `Failed to accept variant: ${reason}`,
  },
  warnings: {
    personaLoadFailed:
      "Could not load saved career profiles. Using default options.",
    missingMasterContent:
      "Your master resume is empty. Open or add content to your main resume file before starting a tailoring run.",
  },
  errors: {
    emptyMasterContent:
      "Master resume content is empty. Add content to your resume file before running tailoring.",
    emptyRewrittenContent:
      "Tailoring finished without generating resume content. Please try again.",
    unknownError: "An unexpected error occurred while tailoring your resume.",
  },
} as const;
