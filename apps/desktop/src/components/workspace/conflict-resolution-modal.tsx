import { useEffect, useMemo, useState } from "react";
import { AlertTriangleIcon, XIcon } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { SplitDiffView } from "@/components/workspace/split-diff-view";
import { lineDiff } from "@/lib/line-diff";
import { toDisplayDiffRows } from "@/lib/diff-display";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";
import { useWorkspaceBannerStore } from "@/stores/workspace-banner-store";
import { cn } from "@/lib/utils";

const CONFLICT_BANNER_DEDUPE_KEY = "external-file-conflicts";

function countDiffBlocks(rows: ReturnType<typeof toDisplayDiffRows>): number {
  let blocks = 0;
  let inChange = false;
  for (const row of rows) {
    if (row.kind === "context") {
      inChange = false;
    } else if (!inChange) {
      blocks += 1;
      inChange = true;
    }
  }
  return Math.max(blocks, rows.some((r) => r.kind !== "context") ? 1 : 0);
}

export function ConflictResolutionModal() {
  const files = useDocumentStore((s) => s.files);
  const conflictModalOpen = useDocumentStore((s) => s.conflictModalOpen);
  const setConflictModalOpen = useDocumentStore((s) => s.setConflictModalOpen);
  const resolveConflictOverwrite = useDocumentStore(
    (s) => s.resolveConflictOverwrite,
  );
  const resolveConflictAcceptDisk = useDocumentStore(
    (s) => s.resolveConflictAcceptDisk,
  );
  const resolveConflictSaveCopy = useDocumentStore(
    (s) => s.resolveConflictSaveCopy,
  );

  const conflictedFiles = useMemo(
    () =>
      files.filter(
        (
          f,
        ): f is ProjectFile & {
          conflict: NonNullable<ProjectFile["conflict"]>;
        } => Boolean(f.conflict),
      ),
    [files],
  );

  const [selectedFileId, setSelectedFileId] = useState<string>("");
  const [busyAction, setBusyAction] = useState<
    "overwrite" | "accept" | "copy" | null
  >(null);

  // Keep selectedFileId valid whenever the conflicted file list changes.
  const activeFile = useMemo(() => {
    if (conflictedFiles.length === 0) return null;
    return (
      conflictedFiles.find((f) => f.id === selectedFileId) ??
      conflictedFiles[0]!
    );
  }, [conflictedFiles, selectedFileId]);

  useEffect(() => {
    if (activeFile && activeFile.id !== selectedFileId) {
      setSelectedFileId(activeFile.id);
    }
  }, [activeFile, selectedFileId]);

  // Surface a workspace banner if the user dismisses the modal while conflicts remain.
  useEffect(() => {
    const bannerStore = useWorkspaceBannerStore.getState();
    const existing = bannerStore.banners.find(
      (b) => b.dedupeKey === CONFLICT_BANNER_DEDUPE_KEY,
    );
    if (conflictedFiles.length === 0 || conflictModalOpen) {
      if (existing) {
        bannerStore.dismiss(existing.id);
      }
      return;
    }

    const count = conflictedFiles.length;
    bannerStore.show({
      kind: "warning",
      dedupeKey: CONFLICT_BANNER_DEDUPE_KEY,
      title:
        count === 1
          ? "1 file has external changes on disk"
          : `${count} files have external changes on disk`,
      message: "Autosave is paused for conflicted files until resolved.",
      actionLabel: "Resolve Conflicts",
      onAction: () => {
        useDocumentStore.getState().setConflictModalOpen(true);
      },
    });
  }, [conflictedFiles.length, conflictModalOpen]);

  const diffMetadata = useMemo(() => {
    const map = new Map<
      string,
      { rows: ReturnType<typeof toDisplayDiffRows>; diffCount: number }
    >();
    for (const file of conflictedFiles) {
      const rows = toDisplayDiffRows(
        lineDiff(file.content ?? "", file.conflict.diskContent),
      );
      map.set(file.id, { rows, diffCount: countDiffBlocks(rows) });
    }
    return map;
  }, [conflictedFiles]);

  if (conflictedFiles.length === 0 || !activeFile) {
    return null;
  }

  const activeDiff = diffMetadata.get(activeFile.id);
  const count = conflictedFiles.length;

  const handleOverwrite = async () => {
    setBusyAction("overwrite");
    try {
      await resolveConflictOverwrite(activeFile.id);
      toast.success(`Overwrote ${activeFile.name} with your edits`);
    } catch (err) {
      toast.error(
        `Failed to overwrite ${activeFile.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleAcceptDisk = async () => {
    setBusyAction("accept");
    try {
      await resolveConflictAcceptDisk(activeFile.id);
      toast.success(`Loaded disk version of ${activeFile.name}`);
    } catch (err) {
      toast.error(
        `Failed to load disk version: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveCopy = async () => {
    setBusyAction("copy");
    try {
      const copyPath = await resolveConflictSaveCopy(activeFile.id);
      if (copyPath) {
        toast.success(`Saved copy to ${copyPath} and loaded disk version`);
      }
    } catch (err) {
      toast.error(
        `Failed to save copy: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Dialog open={conflictModalOpen} onOpenChange={setConflictModalOpen}>
      <DialogContent
        showCloseButton={false}
        className="w-[960px] max-w-[calc(100vw-2rem)] gap-0 overflow-hidden rounded-xl border-border p-0 sm:max-w-[960px]"
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between border-border border-b bg-background px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300">
              <AlertTriangleIcon className="size-5" aria-hidden="true" />
            </div>
            <div className="flex flex-col gap-0.5">
              <DialogTitle className="text-[15px] leading-snug">
                Resolve External File Conflicts
              </DialogTitle>
              <DialogDescription className="text-xs">
                {count} {count === 1 ? "file" : "files"} changed on disk while
                autosave was paused
              </DialogDescription>
            </div>
          </div>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close conflict modal"
            >
              <XIcon className="size-4" />
            </Button>
          </DialogClose>
        </div>

        {/* Modal Body: Left Conflicted-File Queue + Right Side-by-Side Diff */}
        <div className="flex h-[440px] max-h-[65vh] min-h-0 overflow-hidden">
          <aside
            aria-label="Conflicted files"
            className="flex w-[210px] shrink-0 flex-col border-border border-r bg-muted/30"
          >
            <div className="border-border border-b px-3 py-2">
              <span className="font-medium text-[11px] text-muted-foreground uppercase tracking-wider">
                Conflicted Files ({count})
              </span>
            </div>
            <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
              {conflictedFiles.map((file) => {
                const isSelected = file.id === activeFile.id;
                const diffCount = diffMetadata.get(file.id)?.diffCount ?? 0;
                return (
                  <button
                    key={file.id}
                    type="button"
                    onClick={() => setSelectedFileId(file.id)}
                    aria-current={isSelected ? "true" : undefined}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors",
                      isSelected
                        ? "bg-accent font-medium text-accent-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <span className="truncate" title={file.relativePath}>
                      {file.name}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 text-[11px]",
                        isSelected
                          ? "bg-background/80 text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {diffCount} {diffCount === 1 ? "diff" : "diffs"}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-card">
            <SplitDiffView
              rows={activeDiff?.rows ?? []}
              leftLabel="Your Unsaved Edits"
              rightLabel="On Disk (External)"
              className="flex-1"
            />
          </div>
        </div>

        {/* Modal Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-border border-t bg-muted/30 px-5 py-3">
          <p className="text-muted-foreground text-xs">
            Atomic check ensures disk edits are never overwritten silently.
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => void handleSaveCopy()}
            >
              {busyAction === "copy" ? "Saving Copy..." : "Save Copy"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => void handleAcceptDisk()}
            >
              {busyAction === "accept" ? "Loading..." : "Accept Disk Version"}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => void handleOverwrite()}
            >
              {busyAction === "overwrite"
                ? "Overwriting..."
                : "Overwrite Disk with Mine"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
