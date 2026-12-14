import { useMemo, useState } from "react";
import type { DisplayDiffRow } from "@/lib/diff-display";
import { DiffGutter } from "@/components/workspace/diff-primitives";
import { InlineWordDiff } from "@/components/workspace/inline-word-diff";
import { cn } from "@/lib/utils";

const INITIAL_VISIBLE_ROWS = 400;

export interface SplitDiffViewProps {
  rows: DisplayDiffRow[];
  leftLabel?: string;
  rightLabel?: string;
  className?: string;
}

interface NumberedSplitRow {
  row: DisplayDiffRow;
  leftLine: number | null;
  rightLine: number | null;
}

const ROW_BASE =
  "grid grid-cols-[2.5rem_minmax(0,1fr)_2.5rem_minmax(0,1fr)] border-border/40 border-b";
const ROW_WORD = `${ROW_BASE} bg-diff-change-bg`;

const LEFT_CELL_BASE =
  "min-w-0 whitespace-pre-wrap break-words border-border border-r px-3 py-0.5";
const LEFT_CELL_CONTEXT = `${LEFT_CELL_BASE} text-muted-foreground`;
const LEFT_CELL_DEL = `${LEFT_CELL_BASE} bg-diff-remove-bg text-diff-remove-foreground line-through`;

const RIGHT_CELL_BASE = "min-w-0 whitespace-pre-wrap break-words px-3 py-0.5";
const RIGHT_CELL_CONTEXT = `${RIGHT_CELL_BASE} text-muted-foreground`;
const RIGHT_CELL_ADD = `${RIGHT_CELL_BASE} bg-diff-add-bg text-diff-add-foreground`;

/**
 * Shared synchronized side-by-side diff view.
 * Renders aligned left/right columns with independent line numbers,
 * color-coded additions/removals, and inline word-level diffs inside a
 * single synchronized scroll container.
 */
export function SplitDiffView({
  rows,
  leftLabel = "Before",
  rightLabel = "After",
  className,
}: SplitDiffViewProps) {
  const [showAll, setShowAll] = useState(false);

  const numberedRows = useMemo<NumberedSplitRow[]>(() => {
    let leftLine = 0;
    let rightLine = 0;
    return rows.map((row) => {
      if (row.kind === "context" || row.kind === "word") {
        leftLine += 1;
        rightLine += 1;
        return { row, leftLine, rightLine };
      }
      if (row.kind === "del") {
        leftLine += 1;
        return { row, leftLine, rightLine: null };
      }
      rightLine += 1;
      return { row, leftLine: null, rightLine };
    });
  }, [rows]);

  const visibleRows =
    showAll || numberedRows.length <= INITIAL_VISIBLE_ROWS
      ? numberedRows
      : numberedRows.slice(0, INITIAL_VISIBLE_ROWS);
  const hiddenCount = numberedRows.length - visibleRows.length;

  return (
    <div
      data-slot="split-diff-view"
      className={cn(
        "h-full min-h-0 overflow-auto bg-card font-mono text-xs leading-relaxed",
        className,
      )}
    >
      <div className="min-w-full">
        {/* Sticky Column Headers */}
        <div className="sticky top-0 z-10 grid grid-cols-2 divide-x divide-border border-b bg-muted/40 font-sans font-semibold text-[11px]">
          <div className="truncate px-3 py-1.5 text-muted-foreground">
            {leftLabel}
          </div>
          <div className="truncate px-3 py-1.5 text-primary">{rightLabel}</div>
        </div>

        {/* Synchronized Aligned Diff Rows */}
        <div>
          {visibleRows.map(({ row, leftLine, rightLine }, idx) => {
            if (row.kind === "word") {
              return (
                <div key={idx} data-diff-kind="word" className={ROW_WORD}>
                  <DiffGutter kind="word" className="w-auto">
                    {leftLine}
                  </DiffGutter>
                  <div className={LEFT_CELL_BASE}>
                    <InlineWordDiff
                      oldLine={row.oldText}
                      newLine={row.newText}
                      side="old"
                    />
                  </div>
                  <DiffGutter kind="word" className="w-auto">
                    {rightLine}
                  </DiffGutter>
                  <div className={RIGHT_CELL_BASE}>
                    <InlineWordDiff
                      oldLine={row.oldText}
                      newLine={row.newText}
                      side="new"
                    />
                  </div>
                </div>
              );
            }

            if (row.kind === "del") {
              return (
                <div key={idx} data-diff-kind="del" className={ROW_BASE}>
                  <DiffGutter kind="del" className="w-auto">
                    {leftLine}
                  </DiffGutter>
                  <div className={LEFT_CELL_DEL}>{row.text || " "}</div>
                  <div className="col-span-2 bg-muted/30" />
                </div>
              );
            }

            if (row.kind === "add") {
              return (
                <div key={idx} data-diff-kind="add" className={ROW_BASE}>
                  <div className="col-span-2 border-border border-r bg-muted/30" />
                  <DiffGutter kind="add" className="w-auto">
                    {rightLine}
                  </DiffGutter>
                  <div className={RIGHT_CELL_ADD}>{row.text || " "}</div>
                </div>
              );
            }

            return (
              <div key={idx} data-diff-kind="context" className={ROW_BASE}>
                <DiffGutter kind="context" className="w-auto">
                  {leftLine}
                </DiffGutter>
                <div className={LEFT_CELL_CONTEXT}>{row.text || " "}</div>
                <DiffGutter kind="context" className="w-auto">
                  {rightLine}
                </DiffGutter>
                <div className={RIGHT_CELL_CONTEXT}>{row.text || " "}</div>
              </div>
            );
          })}
          {hiddenCount > 0 && (
            <div className="flex items-center justify-center border-border/40 border-b bg-muted/20 px-3 py-2 font-sans text-xs">
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="rounded-md border border-border bg-background px-3 py-1 font-medium text-foreground transition-colors hover:bg-muted"
              >
                Show {hiddenCount.toLocaleString()} more rows (
                {numberedRows.length.toLocaleString()} total)
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
