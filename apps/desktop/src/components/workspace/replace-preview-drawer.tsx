import type React from "react";
import { Loader2Icon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useProjectSearchStore } from "@/stores/project-search-store";
import { jumpToFileLine } from "@/lib/editor/jump-to-file-line";

export const ReplacePreviewDrawer: React.FC<{ className?: string }> = ({
  className,
}) => {
  const replacePreviewOpen = useProjectSearchStore((s) => s.replacePreviewOpen);
  const previewResult = useProjectSearchStore((s) => s.previewResult);
  const selectedPreviewFiles = useProjectSearchStore(
    (s) => s.selectedPreviewFiles,
  );
  const isPreviewLoading = useProjectSearchStore((s) => s.isPreviewLoading);
  const isApplyingReplace = useProjectSearchStore((s) => s.isApplyingReplace);
  const replaceError = useProjectSearchStore((s) => s.replaceError);

  const closeReplacePreview = useProjectSearchStore(
    (s) => s.closeReplacePreview,
  );
  const togglePreviewFile = useProjectSearchStore((s) => s.togglePreviewFile);
  const applyReplace = useProjectSearchStore((s) => s.applyReplace);

  if (!replacePreviewOpen) return null;

  const previewFiles = previewResult?.files ?? [];
  const selectedCount = selectedPreviewFiles.length;

  return (
    <section
      aria-label="Replace Preview Drawer"
      className={cn(
        "flex h-[260px] shrink-0 flex-col border-border border-t bg-muted/20",
        className,
      )}
    >
      {/* Header bar */}
      <div className="flex h-10 shrink-0 items-center justify-between border-border border-b bg-muted/40 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-semibold text-foreground text-xs tracking-tight">
            Replace Preview
          </span>
          <span className="truncate text-muted-foreground text-xs">
            {isPreviewLoading
              ? "Computing diff preview…"
              : `Preview changes across ${previewFiles.length} ${previewFiles.length === 1 ? "file" : "files"}`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={isApplyingReplace}
            onClick={closeReplacePreview}
            className="h-7 rounded-md border border-border bg-background px-2.5 font-medium text-foreground text-xs transition-colors hover:bg-muted disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={
              isPreviewLoading || isApplyingReplace || selectedCount === 0
            }
            onClick={() => void applyReplace()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-3 font-medium text-primary-foreground text-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isApplyingReplace && (
              <Loader2Icon className="size-3 animate-spin" />
            )}
            Apply to {selectedCount} {selectedCount === 1 ? "file" : "files"}
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto bg-background p-3">
        {replaceError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive-tint-foreground text-xs">
            {replaceError}
          </div>
        )}

        {isPreviewLoading ? (
          <div className="flex h-full items-center justify-center gap-2 text-muted-foreground text-xs">
            <Loader2Icon className="size-4 animate-spin" />
            Generating unified diff preview…
          </div>
        ) : previewFiles.length === 0 ? (
          <div className="flex h-full items-center justify-center text-muted-foreground text-xs">
            No matching lines to replace.
          </div>
        ) : (
          previewFiles.map((filePreview) => {
            const isChecked = selectedPreviewFiles.includes(
              filePreview.relativePath,
            );
            return (
              <div
                key={filePreview.relativePath}
                className="overflow-hidden rounded-md border border-border"
              >
                <div className="flex items-center gap-2 border-border border-b bg-muted/40 px-3 py-1.5">
                  <input
                    type="checkbox"
                    aria-label={`Include ${filePreview.relativePath}`}
                    checked={isChecked}
                    onChange={() => togglePreviewFile(filePreview.relativePath)}
                    className="size-3.5 rounded border-border accent-primary"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      jumpToFileLine(
                        filePreview.relativePath,
                        filePreview.hunks[0]?.line ?? 1,
                        1,
                      )
                    }
                    className="truncate font-medium text-foreground text-xs hover:underline"
                  >
                    {filePreview.relativePath}
                  </button>
                  <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                    — {filePreview.replacementCount}{" "}
                    {filePreview.replacementCount === 1
                      ? "replacement"
                      : "replacements"}
                  </span>
                </div>

                <div className="space-y-1 p-2 font-mono text-xs">
                  {filePreview.hunks.map((hunk) => (
                    <div
                      key={`${filePreview.relativePath}:${hunk.line}`}
                      className="space-y-0.5"
                    >
                      <div className="flex items-start gap-2 rounded bg-red-500/12 px-2 py-0.5 text-red-900 dark:bg-red-500/20 dark:text-red-200">
                        <span className="w-4 shrink-0 select-none text-center font-semibold">
                          -
                        </span>
                        <code className="min-w-0 flex-1 break-all line-through">
                          {hunk.before}
                        </code>
                      </div>
                      <div className="flex items-start gap-2 rounded bg-emerald-500/12 px-2 py-0.5 text-emerald-950 dark:bg-emerald-500/20 dark:text-emerald-200">
                        <span className="w-4 shrink-0 select-none text-center font-semibold">
                          +
                        </span>
                        <code className="min-w-0 flex-1 break-all">
                          {hunk.after}
                        </code>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};
