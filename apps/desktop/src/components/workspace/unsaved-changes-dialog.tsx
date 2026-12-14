import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangleIcon } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  flushPendingEditorEdits,
  useDocumentStore,
} from "@/stores/document-store";
import { isTauri } from "@/lib/runtime/is-tauri";

export function UnsavedChangesDialog() {
  const pendingCloseAction = useDocumentStore((s) => s.pendingCloseAction);
  const files = useDocumentStore((s) => s.files);
  const setPendingCloseAction = useDocumentStore(
    (s) => s.setPendingCloseAction,
  );
  const setConflictModalOpen = useDocumentStore((s) => s.setConflictModalOpen);
  const saveAllFiles = useDocumentStore((s) => s.saveAllFiles);
  const forceCloseProject = useDocumentStore((s) => s.forceCloseProject);

  const [isSaving, setIsSaving] = useState(false);

  const { dirtyFiles, conflictedFiles } = useMemo(() => {
    const dirty = files.filter((f) => f.isDirty);
    const conflicted = files.filter((f) => Boolean(f.conflict));
    return { dirtyFiles: dirty, conflictedFiles: conflicted };
  }, [files]);

  if (!pendingCloseAction) {
    return null;
  }

  const isWindowClose = pendingCloseAction === "window";
  const hasConflicts = conflictedFiles.length > 0;
  const affectedFiles = Array.from(
    new Map([...conflictedFiles, ...dirtyFiles].map((f) => [f.id, f])).values(),
  );

  const completeClose = async () => {
    setPendingCloseAction(null);
    if (isWindowClose) {
      if (isTauri()) {
        await invoke("confirm_window_close");
      }
    } else {
      forceCloseProject();
    }
  };

  const handleSaveAndClose = async () => {
    setIsSaving(true);
    try {
      flushPendingEditorEdits();
      await saveAllFiles();
      const latest = useDocumentStore.getState();
      const remainingConflicts = latest.files.filter((f) =>
        Boolean(f.conflict),
      );
      const remainingDirty = latest.files.filter((f) => f.isDirty);

      if (remainingConflicts.length > 0) {
        // A save encountered a disk conflict: abort close and open the modal.
        setPendingCloseAction(null);
        setConflictModalOpen(true);
        return;
      }

      if (remainingDirty.length > 0) {
        toast.error(
          "Some files could not be saved. Review your changes before closing.",
        );
        return;
      }

      await completeClose();
    } catch (err) {
      toast.error(
        `Failed to save changes: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleDiscardAndClose = async () => {
    try {
      await completeClose();
    } catch (err) {
      toast.error(
        `Failed to close: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleResolveConflicts = () => {
    setPendingCloseAction(null);
    setConflictModalOpen(true);
  };

  return (
    <Dialog
      open={Boolean(pendingCloseAction)}
      onOpenChange={(open) => {
        if (!open && !isSaving) {
          setPendingCloseAction(null);
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300">
              <AlertTriangleIcon className="size-4" aria-hidden="true" />
            </div>
            <DialogTitle>
              {hasConflicts
                ? "Unresolved File Conflicts"
                : isWindowClose
                  ? "Unsaved Changes"
                  : "Close Project with Unsaved Changes?"}
            </DialogTitle>
          </div>
          <DialogDescription>
            {hasConflicts
              ? `${conflictedFiles.length} ${conflictedFiles.length === 1 ? "file has" : "files have"} external disk conflicts that must be resolved before saving.`
              : `${dirtyFiles.length} ${dirtyFiles.length === 1 ? "file has" : "files have"} unsaved changes. Closing now will discard those edits unless you save first.`}
          </DialogDescription>
        </DialogHeader>

        {affectedFiles.length > 0 && (
          <ul className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border bg-muted/30 p-2 text-xs">
            {affectedFiles.map((file) => (
              <li
                key={file.id}
                className="flex items-center justify-between gap-2 px-1 py-0.5"
              >
                <span className="truncate font-mono text-foreground">
                  {file.relativePath}
                </span>
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {file.conflict ? "Conflict" : "Unsaved"}
                </span>
              </li>
            ))}
          </ul>
        )}

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="ghost"
            disabled={isSaving}
            onClick={() => setPendingCloseAction(null)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={isSaving}
            onClick={() => void handleDiscardAndClose()}
          >
            Discard & Close
          </Button>
          {hasConflicts ? (
            <Button
              type="button"
              variant="default"
              disabled={isSaving}
              onClick={handleResolveConflicts}
            >
              Resolve Conflicts
            </Button>
          ) : (
            <Button
              type="button"
              variant="default"
              disabled={isSaving}
              onClick={() => void handleSaveAndClose()}
            >
              {isSaving ? "Saving..." : "Save & Close"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
