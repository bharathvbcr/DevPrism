import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, CircleIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  formatStageMs,
  listStageTimings,
  type MatchReport,
  type RunEvent,
  type SynthesisStage,
  type SynthesisStageId,
} from "@/lib/resume-synthesis";
import { RunProgressView, SYNTHESIS_STAGE_ORDER } from "./run-progress-view";

const PIPELINE_STAGES = SYNTHESIS_STAGE_ORDER.filter((id) => id !== "done");

const STAGE_LABELS: Record<string, string> = {
  analyzing: "Analyze JD",
  scoring: "Score blocks",
  selecting: "Select",
  evidence: "Evidence",
  rewriting: "Rewrite",
  critic: "Critic",
  assembling: "Assemble",
};

const STAGE_DESCRIPTIONS: Record<string, string> = {
  analyzing:
    "Extract key skills, seniority, and role title from the job description",
  scoring: "Rank your experience blocks against the role requirements",
  selecting: "Choose the strongest blocks that fit your template length",
  evidence: "Gather supporting facts from your experience and knowledge notes",
  rewriting: "Draft tailored resume bullets grounded in your facts",
  critic: "Review accuracy, verify claims, and fix formatting issues",
  assembling: "Build the LaTeX document and verify the compiled PDF",
};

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
 * Synthesis pipeline board.
 * Idle → compact toggleable stage summary; running/done → live RunProgressView.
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
    <section className="flex flex-col gap-3" aria-label="Synthesis pipeline">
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
        <IdleStageBoard report={report} />
      )}
    </section>
  );
}

function IdleStageBoard({ report }: { report: MatchReport | null }) {
  const [expanded, setExpanded] = useState(false);
  const timings = listStageTimings(report?.stageTimingsMs);

  return (
    <div className="overflow-hidden rounded-lg border border-border/60 bg-muted/10">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/30"
      >
        <div className="flex flex-wrap items-center gap-2">
          {expanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <Badge variant="outline" className="text-[10px]">
            Idle
          </Badge>
          <span className="font-medium text-xs">Synthesis pipeline</span>
          <span className="text-[11px] text-muted-foreground">
            {PIPELINE_STAGES.length} steps
          </span>
        </div>
        <span className="text-[11px] text-muted-foreground">
          {expanded ? "Hide steps" : "Show steps"}
        </span>
      </button>

      {expanded && (
        <ol className="divide-y divide-border/40 border-border/50 border-t">
          {PIPELINE_STAGES.map((id, index) => {
            const timing = timings.find((t) => t.id === id);
            return (
              <li key={id} className="flex items-start gap-3 px-3 py-2.5">
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[10px] text-muted-foreground tabular-nums">
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-xs">
                      {STAGE_LABELS[id] ?? id}
                    </span>
                    {timing && (
                      <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                        last {formatStageMs(timing.ms)}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground leading-snug">
                    {STAGE_DESCRIPTIONS[id] ?? ""}
                  </p>
                </div>
                <CircleIcon className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
