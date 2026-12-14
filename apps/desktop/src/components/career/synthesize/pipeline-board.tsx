import { SparklesIcon } from "lucide-react";
import { CAREER_COPY } from "@/lib/career/copy";
import type {
  MatchReport,
  RunEvent,
  SynthesisStage,
  SynthesisStageId,
} from "@/lib/resume-synthesis";
import { RunProgressView } from "./run-progress-view";

export interface PipelineBoardProps {
  stage: SynthesisStage | null;
  stageId: SynthesisStageId;
  events: RunEvent[];
  report: MatchReport | null;
  elapsedMs: number;
  running: boolean;
  error?: string | null;
  showLivePane?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** When viewing a stored run (affects live-pane / activity gate). */
  viewingStoredRunId?: string | null;
}

/**
 * Right-pane synthesis progress / empty preview surface.
 * Active or historical run → `RunProgressView`; idle → clean empty preview state.
 */
export function PipelineBoard({
  stage,
  stageId,
  events,
  report,
  elapsedMs,
  running,
  error,
  showLivePane = true,
  collapsed = false,
  onToggleCollapsed,
  viewingStoredRunId,
}: PipelineBoardProps) {
  const hasActivity =
    running ||
    events.length > 0 ||
    stageId === "done" ||
    stageId === "cancelled" ||
    stageId === "error" ||
    Boolean(viewingStoredRunId);

  return (
    <section className="flex flex-col gap-3" aria-label="Synthesis output">
      {hasActivity ? (
        <RunProgressView
          stage={stage}
          stageId={stageId}
          events={events}
          report={report}
          elapsedMs={elapsedMs}
          running={running}
          showLivePane={showLivePane}
          collapsed={collapsed}
          onToggleCollapsed={onToggleCollapsed}
          error={error}
        />
      ) : (
        <EmptyPreviewState />
      )}
    </section>
  );
}

function EmptyPreviewState() {
  return (
    <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-lg border border-border/60 border-dashed bg-muted/15 px-6 py-10 text-center">
      <div className="flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <SparklesIcon className="size-4" />
      </div>
      <h2 className="font-medium text-sm">{CAREER_COPY.emptyPreviewTitle}</h2>
      <p className="max-w-sm text-muted-foreground text-xs leading-relaxed">
        {CAREER_COPY.emptyPreviewDescription}
      </p>
    </div>
  );
}
