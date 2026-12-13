import { FolderOpenIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  browserJoin,
  FSA_SCHEME,
  OPFS_SCHEME,
} from "@/lib/browser-project/constants";
import { normalizeProjectName } from "@/lib/project-name";
import { cn } from "@/lib/utils";

export type BrowserStorageMode = "opfs" | "fsa";

interface ProjectStorageSelectorProps {
  storageMode: BrowserStorageMode;
  onStorageModeChange: (mode: BrowserStorageMode) => void;
  projectName: string;
  linkedFolder: string | null;
  onChooseLinkedFolder: () => void;
  compact?: boolean;
}

/**
 * Always-visible browser preview storage selector (`In-browser storage` vs
 * `Linked folder`) with live destination preview.
 */
export function ProjectStorageSelector({
  storageMode,
  onStorageModeChange,
  projectName,
  linkedFolder,
  onChooseLinkedFolder,
  compact = false,
}: ProjectStorageSelectorProps) {
  const normalizedName = normalizeProjectName(projectName) || "...";
  const opfsPreview = `${OPFS_SCHEME}${normalizedName}`;
  const linkedPreview = linkedFolder
    ? linkedFolder.startsWith(FSA_SCHEME)
      ? browserJoin(linkedFolder, normalizedName)
      : `${linkedFolder}/${normalizedName}`
    : null;

  return (
    <div
      className={cn("space-y-3", compact ? "p-3.5" : "p-4")}
      data-testid="browser-storage-selector"
    >
      <div className="flex items-center justify-between">
        <span className="font-medium text-foreground text-sm">
          Storage location
        </span>
      </div>

      {/* Two-option segmented control */}
      <div
        role="tablist"
        aria-label="Storage location"
        className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={storageMode === "opfs"}
          onClick={() => onStorageModeChange("opfs")}
          className={cn(
            "rounded-md px-3 py-1.5 font-medium text-xs transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            storageMode === "opfs"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          In-browser storage
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={storageMode === "fsa"}
          onClick={() => onStorageModeChange("fsa")}
          className={cn(
            "rounded-md px-3 py-1.5 font-medium text-xs transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            storageMode === "fsa"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Linked folder
        </button>
      </div>

      {/* Live destination preview */}
      {storageMode === "opfs" ? (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <code className="truncate font-mono text-foreground/80 text-xs">
            {opfsPreview}
          </code>
          <span className="shrink-0 text-muted-foreground text-xs">
            Saved in this browser
          </span>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          {linkedPreview ? (
            <code className="min-w-0 flex-1 truncate font-mono text-foreground/80 text-xs">
              {linkedPreview}
            </code>
          ) : (
            <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
              Choose a local folder to save into
            </span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 gap-1.5 rounded-md border-border/60 px-2.5 text-xs"
            onClick={onChooseLinkedFolder}
          >
            <FolderOpenIcon className="size-3.5" />
            {linkedFolder ? "Change" : "Choose"}
          </Button>
        </div>
      )}
    </div>
  );
}
