/**
 * Synthesize tab components.
 *
 * Mount points:
 * - `ReadinessStrip` → top of `CareerSynthesizeTab` (unified preflight + data readiness)
 * - `AddKnowledgeDialog` → readiness strip action (kb-integration)
 * - `PipelineBoard` → collapsible idle pipeline summary + live RunProgressView
 * - `RunProgressView` → live/done activity (composed inside PipelineBoard)
 * - `BlockDiffCards` / `GapAnalysisPanel` / results / history → post-run UX
 */

export { AddKnowledgeDialog } from "./add-knowledge-dialog";
export { KnowledgePanel } from "./knowledge-panel";
export { PipelineBoard } from "./pipeline-board";
export { ReadinessStrip, type ReadinessStripProps } from "./readiness-strip";
export { RunProgressView, SYNTHESIS_STAGE_ORDER } from "./run-progress-view";
export {
  BlockDiffCards,
  GapAnalysisPanel,
  LiveScoredBlocksTable,
  MatchReportPanel,
  ResultPreviewPanel,
  buildBlockDiffs,
} from "./run-results";
export {
  CREATE_NEW_MASTER,
  SynthesizeForm,
  type SynthesizeFormProps,
} from "./synthesize-form";
export { RunsHistory } from "./runs-history";
