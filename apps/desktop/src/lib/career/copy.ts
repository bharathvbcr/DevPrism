/**
 * Centralized plain-language user-facing copy for the Career workspace.
 *
 * Keeps raw model IDs, algorithm jargon, internal hashes, and database terms
 * out of the UI while giving every Career tab consistent phrasing.
 */

import type { SynthesisStageId } from "@/lib/resume-synthesis";

export const CAREER_STAGE_LABELS: Record<SynthesisStageId, string> = {
  idle: "Ready",
  analyzing: "Analyze job",
  scoring: "Match experience",
  selecting: "Choose highlights",
  evidence: "Gather supporting notes",
  rewriting: "Tailor bullets",
  critic: "Review accuracy",
  assembling: "Build resume",
  done: "Done",
  cancelled: "Cancelled",
  error: "Failed",
};

export const CAREER_STAGE_DESCRIPTIONS: Record<string, string> = {
  analyzing:
    "Identify key skills, seniority, and role title from the job description",
  scoring: "Rank your experience blocks against the role requirements",
  selecting: "Choose the strongest experiences that fit the resume layout",
  evidence: "Find supporting details from your knowledge notes and facts",
  rewriting: "Tailor bullet points to match the role while staying truthful",
  critic: "Check accuracy and fix unsupported claims",
  assembling: "Format the LaTeX document and compile the PDF",
};

export const CAREER_COPY = {
  // Career header health status pill
  healthLabel: "Career health",
  healthChecking: "Checking…",
  healthReady: "Ready",
  healthLimited: "Limited",
  healthSetupNeeded: "Setup needed",

  // Readiness rows & messages
  aiWritingTitle: "AI writing",
  aiWritingReady: "AI provider ready",
  aiWritingMissing: "Connect an AI chat provider in Settings",
  openAiSettings: "Open AI settings",

  semanticSearchTitle: "Semantic search",
  semanticSearchReady: "Semantic search ready",
  semanticSearchUnreachable:
    "Semantic search is offline. Start your local search service or check AI settings.",
  semanticSearchNoModel:
    "No search model installed. Install a local search model or configure one in AI settings.",
  semanticSearchUnavailable:
    "Semantic search is unavailable. Check AI settings to enable deeper matching.",
  semanticSearchInstallAction: "Install search model",
  semanticSearchInstallingToast: "Installing local search model…",

  // Search indexing actions & feedback (Database + Knowledge + Health popover)
  indexExperienceAction: "Update search index",
  indexKnowledgeAction: "Update search index",
  indexPendingAction: (count: number) => `Update search index (${count})`,
  indexAllUpToDate: "All items are already indexed for search",
  indexUpdatedCount: (count: number, noun: "block" | "note" | "item") =>
    `Indexed ${count} ${noun}${count === 1 ? "" : "s"} for search`,
  indexDeferredTitle: "Search indexing deferred",
  indexDeferredNotice:
    "Saved without search indexing. Install a search model or check AI settings, then update the search index.",
  indexDeferredToast:
    "Search indexing is still unavailable. Install a search model or open AI settings.",
  indexCoverageUnknown:
    "Couldn't verify search index coverage — refresh to retry.",
  missingIndexBadge: (count: number) => `${count} not indexed`,
  missingIndexBadgeTitle: "Items not yet indexed for semantic search",

  // Experience & Knowledge health rows
  experienceBlocksTitle: "Experience blocks",
  experienceBlocksEmpty:
    "No experience blocks yet — import a resume or add blocks first.",
  experienceBlocksUnknown:
    "Could not load experience blocks — data coverage unknown.",
  experienceBlocksCount: (count: number) =>
    `${count} experience block${count === 1 ? "" : "s"}`,
  openDatabase: "Open Database",

  knowledgeSourcesTitle: "Knowledge sources",
  knowledgeSourcesEmpty: "No knowledge sources yet",
  knowledgeSourcesUnknown: "Knowledge source lookup failed",
  knowledgeSourcesCount: (count: number) =>
    `${count} knowledge source${count === 1 ? "" : "s"}`,
  openKnowledge: "Open Knowledge",

  // Synthesize confirmation dialog when semantic search is unavailable
  confirmWithoutSemanticSearchTitle: "Continue without semantic search?",
  confirmWithoutSemanticSearchDescription:
    "Semantic search is currently unavailable. Resume synthesis will use keyword matching only and skip knowledge-base lookup.",
  confirmWithoutSemanticSearchConfirm: "Continue",
  confirmWithoutSemanticSearchCancel: "Cancel",

  // Synthesize composer & empty preview state
  runSynthesisAction: "Run synthesis",
  synthesizingAction: "Synthesizing…",
  emptyPreviewTitle: "Ready to tailor a resume",
  emptyPreviewDescription:
    "Paste a job description on the left and run synthesis to preview the tailored resume, bullet changes, and match report here.",

  // Run history
  runsHistoryTitle: "Recent runs",
  runsHistorySubtitle:
    "Reopen a previous tailored resume from your career history.",
  runsHistoryEmpty: "No saved runs yet.",
  runsHistoryUntitledRole: "Untitled role",
  runsHistoryMeta: (templateName: string, when: string) =>
    `${templateName} · ${when}`,

  // Shared Resume Profile dialog
  resumeProfileButton: "Resume profile",
  resumeProfileTitle: "Resume profile",
  resumeProfileDescription:
    "Contact details and fallback summary used at the top of generated resumes. Saved automatically in local settings.",
  resumeProfileMissingNote:
    "Add your name and email in Resume profile so the generated header is complete.",
  resumeProfileOpenAction: "Edit profile",
} as const;
