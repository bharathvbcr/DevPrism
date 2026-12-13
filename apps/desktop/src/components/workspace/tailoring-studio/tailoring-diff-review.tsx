import { useState, useMemo } from "react";
import { lineDiff, diffStats } from "@/lib/line-diff";
import { toDisplayDiffRows } from "@/lib/diff-display";
import { DiffRow, DiffStatBadge } from "@/components/workspace/diff-primitives";
import { SplitDiffView } from "@/components/workspace/split-diff-view";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  CheckCircle2Icon,
  AlertTriangleIcon,
  SparklesIcon,
  ColumnsIcon,
  AlignLeftIcon,
  Loader2Icon,
  FileCheckIcon,
} from "lucide-react";

interface TailoringDiffReviewProps {
  masterContent: string;
  tailoredContent: string;
  atsScore: number;
  metricsPreserved: boolean;
  phasesCompleted: number;
  onAccept: () => Promise<void>;
  onDiscard: () => void;
  accepting?: boolean;
}

export function TailoringDiffReview({
  masterContent,
  tailoredContent,
  atsScore,
  metricsPreserved,
  phasesCompleted,
  onAccept,
  onDiscard,
  accepting = false,
}: TailoringDiffReviewProps) {
  const [viewMode, setViewMode] = useState<"split" | "unified">("unified");

  // Compute diffs
  const rawDiff = useMemo(
    () => lineDiff(masterContent, tailoredContent),
    [masterContent, tailoredContent],
  );

  const displayRows = useMemo(() => toDisplayDiffRows(rawDiff), [rawDiff]);

  const stats = useMemo(() => diffStats(rawDiff), [rawDiff]);

  return (
    <div className="flex h-full min-h-0 flex-col space-y-4">
      {/* Top Banner: Verification Metrics & View Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/30 p-3">
        <div className="flex flex-wrap items-center gap-3">
          {/* ATS Match Gauge */}
          <div className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-1.5">
            <SparklesIcon className="size-4 text-success-text" />
            <div>
              <span className="font-bold text-success-text text-xs">
                {atsScore}% ATS Match
              </span>
              <span className="ml-1 text-[10px] text-success-text">
                (Readiness Scored)
              </span>
            </div>
          </div>

          {/* Metric Preservation Summary */}
          <div
            className={cn(
              "flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-medium text-xs",
              metricsPreserved
                ? "border-success/30 bg-success/10 text-success-text"
                : "border-warning/30 bg-warning/10 text-warning-text",
            )}
          >
            {metricsPreserved ? (
              <>
                <CheckCircle2Icon className="size-4 text-success-text" />
                <span>All Metrics Preserved</span>
              </>
            ) : (
              <>
                <AlertTriangleIcon className="size-4 text-warning-text" />
                <span>Metric Invariant Warning</span>
              </>
            )}
          </div>

          {/* Diff Stats */}
          <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
            <DiffStatBadge added={stats.added} removed={stats.removed} />
            <span>({phasesCompleted} phases)</span>
          </div>
        </div>

        {/* View Mode Switcher */}
        <div className="flex items-center gap-1 rounded-lg border bg-background p-1 text-xs">
          <Button
            type="button"
            variant={viewMode === "unified" ? "default" : "ghost"}
            size="sm"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setViewMode("unified")}
          >
            <AlignLeftIcon className="size-3" />
            Unified Diff
          </Button>
          <Button
            type="button"
            variant={viewMode === "split" ? "default" : "ghost"}
            size="sm"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setViewMode("split")}
          >
            <ColumnsIcon className="size-3" />
            Side-by-Side
          </Button>
        </div>
      </div>

      {/* Diff Content Box */}
      <div className="min-h-0 flex-1 overflow-hidden rounded-xl border bg-card">
        {viewMode === "unified" ? (
          /* Unified Diff View */
          <div className="h-full overflow-y-auto font-mono text-xs leading-relaxed">
            <table className="w-full border-collapse">
              <tbody>
                {displayRows.map((row, idx) => (
                  <DiffRow
                    key={idx}
                    asTableRow
                    kind={row.kind}
                    showLineNumber
                    newLineNumber={idx + 1}
                    text={row.kind === "word" ? undefined : row.text}
                    oldText={row.kind === "word" ? row.oldText : undefined}
                    newText={row.kind === "word" ? row.newText : undefined}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          /* Side-by-Side Split View */
          <SplitDiffView
            rows={displayRows}
            leftLabel="Canonical Master Document"
            rightLabel={`Tailored Variant Output (${atsScore}% ATS)`}
            className="h-full"
          />
        )}
      </div>

      {/* Footer Actions */}
      <div className="flex items-center justify-between border-t pt-3">
        <Button
          variant="outline"
          size="sm"
          onClick={onDiscard}
          disabled={accepting}
        >
          Discard / Edit Prompt
        </Button>

        <Button
          size="sm"
          onClick={onAccept}
          disabled={accepting}
          className="gap-2 bg-success text-success-foreground hover:opacity-90"
        >
          {accepting ? (
            <>
              <Loader2Icon className="size-4 animate-spin" />
              Opening in Editor...
            </>
          ) : (
            <>
              <FileCheckIcon className="size-4" />
              Accept & Open in Editor
            </>
          )}
        </Button>
      </div>
    </div>
  );
}
