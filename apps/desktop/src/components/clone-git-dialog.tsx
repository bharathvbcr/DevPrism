import { type FormEvent, useEffect, useState } from "react";
import { AlertCircleIcon, InfoIcon, Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  cloneGitProject,
  deriveProjectNameFromGitUrl,
  validateGitBranch,
  validateGitUrl,
  type ImportedProject,
} from "@/lib/project-import-client";
import { isTauri } from "@/lib/runtime/is-tauri";

interface CloneGitDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloned: (project: ImportedProject) => Promise<void> | void;
}

export function CloneGitDialog({
  open,
  onOpenChange,
  onCloned,
}: CloneGitDialogProps) {
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [projectName, setProjectName] = useState("");
  const [projectNameTouched, setProjectNameTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isCloning, setIsCloning] = useState(false);

  const desktopMode = isTauri();

  useEffect(() => {
    if (!open) {
      setUrl("");
      setBranch("");
      setProjectName("");
      setProjectNameTouched(false);
      setError(null);
      setIsCloning(false);
    }
  }, [open]);

  const handleUrlChange = (nextUrl: string) => {
    setUrl(nextUrl);
    if (error) setError(null);
    if (!projectNameTouched) {
      setProjectName(deriveProjectNameFromGitUrl(nextUrl));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isCloning) return;

    const urlError = validateGitUrl(url);
    if (urlError) {
      setError(urlError);
      return;
    }

    const branchError = validateGitBranch(branch);
    if (branchError) {
      setError(branchError);
      return;
    }

    setError(null);
    setIsCloning(true);
    try {
      const imported = await cloneGitProject({
        url: url.trim(),
        branch: branch.trim() || undefined,
        projectName: projectName.trim() || undefined,
      });
      onOpenChange(false);
      await onCloned(imported);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCloning(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && isCloning) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Clone Git Repository</DialogTitle>
          <DialogDescription className="sr-only">
            Clone a LaTeX or Typst Git repository into DevPrism.
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="space-y-4"
        >
          <div className="space-y-1.5">
            <label
              htmlFor="clone-repo-url"
              className="block font-medium text-foreground text-xs"
            >
              Repository URL
            </label>
            <input
              id="clone-repo-url"
              type="text"
              autoFocus
              disabled={isCloning}
              value={url}
              onChange={(event) => handleUrlChange(event.target.value)}
              placeholder="https://github.com/user/paper.git"
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-60"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="clone-repo-branch"
              className="block font-medium text-foreground text-xs"
            >
              Branch (optional)
            </label>
            <input
              id="clone-repo-branch"
              type="text"
              disabled={isCloning}
              value={branch}
              onChange={(event) => {
                setBranch(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Default branch"
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-60"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="clone-project-name"
              className="block font-medium text-foreground text-xs"
            >
              Project name
            </label>
            <input
              id="clone-project-name"
              type="text"
              disabled={isCloning}
              value={projectName}
              onChange={(event) => {
                setProjectNameTouched(true);
                setProjectName(event.target.value);
              }}
              placeholder="Derived from repository URL"
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-60"
            />
          </div>

          {desktopMode ? (
            <p className="text-muted-foreground text-xs leading-relaxed">
              Supports public or SSH repositories containing LaTeX (.tex) or
              Typst (.typ) files.
            </p>
          ) : (
            <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Web mode imports public GitHub or GitLab HTTPS repositories when
                CORS allows. For private or SSH repositories, download a .zip
                archive and use Import ZIP Archive, or use the DevPrism desktop
                app.
              </span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive-tint-foreground text-xs leading-relaxed"
            >
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              disabled={isCloning}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isCloning || !url.trim()}>
              {isCloning ? (
                <>
                  <Loader2Icon className="mr-2 size-4 animate-spin" />
                  Cloning…
                </>
              ) : (
                "Clone & Open"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
