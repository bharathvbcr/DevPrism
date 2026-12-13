import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { toast } from "sonner";
import {
  ArchiveIcon,
  FileTextIcon,
  GitBranchIcon,
  Loader2Icon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineBanner } from "@/components/ui/inline-banner";
import { Input } from "@/components/ui/input";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  collectBrowserDropFiles,
  hasBrowserFileDrag,
} from "@/lib/browser-project/drag-drop";
import {
  detectProjectFormatFromFiles,
  repoNameFromGitUrl,
  sanitizeProjectName,
  validateGitUrlClient,
  type ZipProjectInspection,
} from "@/lib/browser-project/constants";
import {
  cloneGitProject,
  importLooseFromFiles,
  importLooseProjectPaths,
  importZipFromFile,
  importZipProject,
  inspectZipFromFile,
  inspectZipProject,
  pickProjectFiles,
} from "@/lib/project-import-client";
import { getProjectNameError, normalizeProjectName } from "@/lib/project-name";
import {
  applySpaceModelForProject,
  formatNewProjectSetupToast,
  setupNewProjectInSpace,
} from "@/lib/space-project";
import { useDocumentStore } from "@/stores/document-store";
import { useProjectStore } from "@/stores/project-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { cn } from "@/lib/utils";
import {
  NewProjectSpaceHint,
  WizardHeader,
  WizardOnboardingStep,
  type CreationMode,
} from "./project-wizard";
import { WizardSetupChecklist } from "./wizard-setup-checklist";

type StagedImportSource =
  | {
      kind: "zip-desktop";
      zipPath: string;
      displayName: string;
      inspection: ZipProjectInspection;
    }
  | {
      kind: "zip-browser";
      file: File;
      displayName: string;
      inspection: ZipProjectInspection;
    }
  | {
      kind: "loose-desktop";
      paths: string[];
      displayName: string;
      inspection: ZipProjectInspection;
    }
  | {
      kind: "loose-browser";
      files: Array<File | { file: File; relativePath: string }>;
      displayName: string;
      inspection: ZipProjectInspection;
    };

function formatDisplayLabel(format: ZipProjectInspection["format"]): string {
  return format === "typst" ? "Typst (.typ)" : "LaTeX (.tex)";
}

function buildLooseInspection(
  relativePaths: string[],
  totalBytes: number,
): ZipProjectInspection {
  const detected = detectProjectFormatFromFiles(relativePaths);
  if (!detected) {
    throw new Error(
      "Select at least one LaTeX (.tex) or Typst (.typ) file to create a project.",
    );
  }
  const entryBase = detected.entryFile.split("/").pop() ?? detected.entryFile;
  const defaultStem =
    detected.format === "typst" ? "typst-project" : "latex-project";
  const rawStem = entryBase.replace(/\.(tex|ltx|typ)$/i, "") || defaultStem;
  const stem =
    rawStem.toLowerCase() === "main" || rawStem.toLowerCase() === "document"
      ? defaultStem
      : rawStem;
  return {
    suggestedName: sanitizeProjectName(stem),
    format: detected.format,
    entryFile: detected.entryFile,
    fileCount: relativePaths.length,
    totalBytes,
    texCount: detected.texCount,
    typstCount: detected.typstCount,
  };
}

interface ImportProjectViewProps {
  onBack: () => void;
  onSelectMode?: (mode: CreationMode) => void;
  onOpenSettings?: () => void;
}

export function ImportProjectView({
  onBack,
  onSelectMode,
  onOpenSettings,
}: ImportProjectViewProps) {
  const desktopRuntime = isTauri();
  const [stagedSource, setStagedSource] = useState<StagedImportSource | null>(
    null,
  );
  const [activeSourceKind, setActiveSourceKind] = useState<"archive" | "git">(
    "archive",
  );
  const [projectName, setProjectName] = useState("");
  const [projectNameError, setProjectNameError] = useState("");
  const [isInspecting, setIsInspecting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const [gitUrl, setGitUrl] = useState("");
  const [gitBranch, setGitBranch] = useState("");
  const [gitError, setGitError] = useState<string | null>(null);
  const gitNameTouchedRef = useRef(false);

  const browserZipInputRef = useRef<HTMLInputElement>(null);
  const browserFilesInputRef = useRef<HTMLInputElement>(null);

  const addRecentProject = useProjectStore((s) => s.addRecentProject);
  const openProject = useDocumentStore((s) => s.openProject);

  const stageDesktopPaths = useCallback(async (paths: string[]) => {
    if (paths.length === 0) return;
    setImportError(null);
    setGitError(null);
    setActiveSourceKind("archive");

    const zipPath = paths.find((p) => p.toLowerCase().endsWith(".zip"));
    if (zipPath && paths.length === 1) {
      setIsInspecting(true);
      try {
        const inspection = await inspectZipProject(zipPath);
        const displayName = zipPath.split(/[/\\]/).pop() ?? zipPath;
        setStagedSource({
          kind: "zip-desktop",
          zipPath,
          displayName,
          inspection,
        });
        setProjectName(inspection.suggestedName);
        setProjectNameError("");
      } catch (err) {
        setStagedSource(null);
        setImportError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsInspecting(false);
      }
      return;
    }

    try {
      const names = paths.map((p) => p.split(/[/\\]/).pop() ?? p);
      const inspection = buildLooseInspection(names, 0);
      const displayName =
        names.length === 1
          ? names[0]
          : `${names[0]} + ${names.length - 1} more`;
      setStagedSource({
        kind: "loose-desktop",
        paths,
        displayName,
        inspection,
      });
      setProjectName(inspection.suggestedName);
      setProjectNameError("");
    } catch (err) {
      setStagedSource(null);
      setImportError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const stageBrowserFiles = useCallback(
    async (items: Array<File | { file: File; relativePath: string }>) => {
      if (items.length === 0) return;
      setImportError(null);
      setGitError(null);
      setActiveSourceKind("archive");

      const asRecords = items.map((item) =>
        item instanceof File
          ? { file: item, relativePath: item.webkitRelativePath || item.name }
          : item,
      );

      const zipItem = asRecords.find((item) =>
        item.file.name.toLowerCase().endsWith(".zip"),
      );
      if (zipItem && asRecords.length === 1) {
        setIsInspecting(true);
        try {
          const inspection = await inspectZipFromFile(zipItem.file);
          setStagedSource({
            kind: "zip-browser",
            file: zipItem.file,
            displayName: zipItem.file.name,
            inspection,
          });
          setProjectName(inspection.suggestedName);
          setProjectNameError("");
        } catch (err) {
          setStagedSource(null);
          setImportError(err instanceof Error ? err.message : String(err));
        } finally {
          setIsInspecting(false);
        }
        return;
      }

      try {
        const relativePaths = asRecords.map((r) => r.relativePath);
        const totalBytes = asRecords.reduce((acc, r) => acc + r.file.size, 0);
        const inspection = buildLooseInspection(relativePaths, totalBytes);
        const displayName =
          asRecords.length === 1
            ? asRecords[0].file.name
            : `${asRecords[0].file.name} + ${asRecords.length - 1} more`;
        setStagedSource({
          kind: "loose-browser",
          files: asRecords,
          displayName,
          inspection,
        });
        setProjectName(inspection.suggestedName);
        setProjectNameError("");
      } catch (err) {
        setStagedSource(null);
        setImportError(err instanceof Error ? err.message : String(err));
      }
    },
    [],
  );

  // Drag-and-drop support (desktop native webview + browser HTML5).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    if (desktopRuntime) {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (cancelled) return;
          const { type } = event.payload;
          if (type === "enter" || type === "over") {
            setIsDragOver(true);
          } else if (type === "leave") {
            setIsDragOver(false);
          } else if (type === "drop") {
            setIsDragOver(false);
            const paths = (event.payload as { paths?: string[] }).paths ?? [];
            if (paths.length > 0) {
              void stageDesktopPaths(paths);
            }
          }
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }

    const onDragOver = (event: DragEvent) => {
      if (!hasBrowserFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setIsDragOver(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget && event.currentTarget instanceof Node) {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
      }
      setIsDragOver(false);
    };
    const onDrop = (event: DragEvent) => {
      if (desktopRuntime || !hasBrowserFileDrag(event.dataTransfer)) return;
      if (!event.dataTransfer) return;
      event.preventDefault();
      setIsDragOver(false);
      void collectBrowserDropFiles(event.dataTransfer).then((items) => {
        if (items.length > 0) {
          void stageBrowserFiles(items);
        }
      });
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    return () => {
      cancelled = true;
      unlisten?.();
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [desktopRuntime, stageBrowserFiles, stageDesktopPaths]);

  const handleChooseZip = async () => {
    if (desktopRuntime) {
      const selected = await pickProjectFiles({
        title: "Choose .zip Archive",
        multiple: false,
        filters: [{ name: "ZIP Archives", extensions: ["zip"] }],
      });
      if (selected && selected.length > 0) {
        await stageDesktopPaths(selected);
      }
      return;
    }
    browserZipInputRef.current?.click();
  };

  const handleChooseLooseFiles = async () => {
    if (desktopRuntime) {
      const selected = await pickProjectFiles({
        title: "Choose .tex or .typ Files",
        multiple: true,
        filters: [
          {
            name: "LaTeX & Typst Files",
            extensions: [
              "tex",
              "ltx",
              "typ",
              "bib",
              "cls",
              "sty",
              "png",
              "jpg",
              "pdf",
            ],
          },
        ],
      });
      if (selected && selected.length > 0) {
        await stageDesktopPaths(selected);
      }
      return;
    }
    browserFilesInputRef.current?.click();
  };

  const finalizeImportedProject = async (
    imported: { path: string; name: string },
    verb: string,
  ) => {
    const setup = await setupNewProjectInSpace(imported.path);
    addRecentProject(imported.path, imported.name);
    applySpaceModelForProject(imported.path);
    useSetupFlowStore.getState().completeOnboarding();
    await openProject(imported.path);
    toast.success(
      formatNewProjectSetupToast(setup, `${verb} "${imported.name}"`),
    );
  };

  const handleImportStaged = async () => {
    if (!stagedSource) return;
    const trimmedName = normalizeProjectName(projectName);
    const nameErr = getProjectNameError(projectName);
    if (nameErr) {
      setProjectNameError(nameErr);
      return;
    }

    setIsImporting(true);
    setImportError(null);
    try {
      let imported: { path: string; name: string };
      if (stagedSource.kind === "zip-desktop") {
        imported = await importZipProject(stagedSource.zipPath, trimmedName);
      } else if (stagedSource.kind === "zip-browser") {
        imported = await importZipFromFile(stagedSource.file, trimmedName);
      } else if (stagedSource.kind === "loose-desktop") {
        imported = await importLooseProjectPaths(
          stagedSource.paths,
          trimmedName,
        );
      } else {
        imported = await importLooseFromFiles(stagedSource.files, trimmedName);
      }
      await finalizeImportedProject(imported, "Imported");
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsImporting(false);
    }
  };

  const handleCloneGit = async () => {
    if (!desktopRuntime) return;
    const urlValidation = validateGitUrlClient(gitUrl);
    if (urlValidation) {
      setGitError(urlValidation);
      return;
    }
    const customName = normalizeProjectName(projectName);
    if (activeSourceKind === "git" && customName) {
      const nameErr = getProjectNameError(customName);
      if (nameErr) {
        setProjectNameError(nameErr);
        return;
      }
    }

    setIsImporting(true);
    setGitError(null);
    setImportError(null);
    try {
      const imported = await cloneGitProject({
        url: gitUrl.trim(),
        branch: gitBranch.trim() || undefined,
        projectName:
          activeSourceKind === "git" && customName ? customName : undefined,
      });
      await finalizeImportedProject(imported, "Cloned");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setGitError(message);
      setImportError(message);
    } finally {
      setIsImporting(false);
    }
  };

  const isGitMode = activeSourceKind === "git" && desktopRuntime;
  const sanitizedPreviewName =
    normalizeProjectName(projectName) ||
    (isGitMode && gitUrl.trim()
      ? repoNameFromGitUrl(gitUrl)
      : stagedSource?.inspection.suggestedName) ||
    "untitled-project";
  const destinationPreview = desktopRuntime
    ? `~/Documents/DevPrism/${sanitizedPreviewName}`
    : `Browser storage / ${sanitizedPreviewName}`;

  const canSubmit = isGitMode
    ? Boolean(
        desktopRuntime &&
          gitUrl.trim() &&
          !validateGitUrlClient(gitUrl) &&
          (!projectName.trim() || !getProjectNameError(projectName)) &&
          !isImporting,
      )
    : Boolean(
        stagedSource &&
          !getProjectNameError(projectName) &&
          !isInspecting &&
          !isImporting,
      );

  return (
    <div className="flex h-full flex-col bg-background">
      <WizardHeader mode="import" onBack={onBack} onSelectMode={onSelectMode} />
      <WizardOnboardingStep step={2} />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1100px] px-6 py-8">
          <WizardSetupChecklist
            className="mb-6"
            onOpenSettings={onOpenSettings}
          />

          <div className="flex flex-col items-start gap-6 lg:flex-row lg:gap-8">
            {/* Left column: Import sources */}
            <section
              aria-label="Import sources"
              className="flex w-full flex-col gap-6 lg:w-[60%]"
            >
              {/* Card 1: Import Archive or Files */}
              <article className="rounded-xl border border-border bg-card p-6">
                <h2 className="mb-4 font-semibold text-foreground text-sm">
                  Import Archive or Files
                </h2>

                <div
                  className={cn(
                    "flex flex-col items-center justify-center rounded-lg border border-dashed p-8 text-center transition-colors",
                    isDragOver
                      ? "border-primary bg-primary/5"
                      : "border-border bg-muted/20 hover:bg-muted/35",
                  )}
                >
                  <div className="mb-3 flex size-10 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground shadow-xs">
                    {isInspecting ? (
                      <Loader2Icon className="size-5 animate-spin text-primary" />
                    ) : (
                      <ArchiveIcon className="size-5" />
                    )}
                  </div>
                  <p className="mb-4 max-w-xs text-muted-foreground text-xs leading-relaxed">
                    Drop an Overleaf or Typst{" "}
                    <span className="font-mono text-foreground">.zip</span>{" "}
                    archive, or{" "}
                    <span className="font-mono text-foreground">.tex</span> /{" "}
                    <span className="font-mono text-foreground">.typ</span>{" "}
                    files
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isInspecting || isImporting}
                      onClick={() => void handleChooseZip()}
                    >
                      Choose .zip File
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isInspecting || isImporting}
                      onClick={() => void handleChooseLooseFiles()}
                    >
                      Choose .tex / .typ Files
                    </Button>
                  </div>

                  {/* Hidden browser file pickers */}
                  {!desktopRuntime && (
                    <>
                      <input
                        ref={browserZipInputRef}
                        type="file"
                        accept=".zip"
                        aria-label="Choose .zip archive"
                        className="sr-only"
                        onChange={(e) => {
                          const files = e.target.files
                            ? [...e.target.files]
                            : [];
                          e.target.value = "";
                          if (files.length > 0) {
                            void stageBrowserFiles(files);
                          }
                        }}
                      />
                      <input
                        ref={browserFilesInputRef}
                        type="file"
                        multiple
                        accept=".tex,.ltx,.typ,.bib,.cls,.sty,.png,.jpg,.jpeg,.pdf"
                        aria-label="Choose LaTeX or Typst files"
                        className="sr-only"
                        onChange={(e) => {
                          const files = e.target.files
                            ? [...e.target.files]
                            : [];
                          e.target.value = "";
                          if (files.length > 0) {
                            void stageBrowserFiles(files);
                          }
                        }}
                      />
                    </>
                  )}
                </div>
              </article>

              {/* Card 2: Clone from Git */}
              <article className="rounded-xl border border-border bg-card p-6">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <h2 className="font-semibold text-foreground text-sm">
                    Clone from Git
                  </h2>
                  {!desktopRuntime && (
                    <span className="rounded-md bg-muted px-2 py-0.5 font-medium text-[11px] text-muted-foreground">
                      Desktop only
                    </span>
                  )}
                </div>

                {!desktopRuntime && (
                  <p className="mb-4 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
                    Direct Git cloning (including SSH and private repositories)
                    requires the DevPrism desktop app. In the browser, download
                    your repository as a{" "}
                    <span className="font-mono text-foreground">.zip</span>{" "}
                    archive and drop it above.
                  </p>
                )}

                <form
                  className="space-y-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleCloneGit();
                  }}
                >
                  <div>
                    <label
                      htmlFor="import-repo-url"
                      className="mb-1.5 block font-medium text-foreground text-xs"
                    >
                      Repository URL
                    </label>
                    <Input
                      id="import-repo-url"
                      type="text"
                      disabled={!desktopRuntime || isImporting}
                      placeholder="https://github.com/org/paper.git"
                      value={gitUrl}
                      onFocus={() => {
                        if (desktopRuntime) setActiveSourceKind("git");
                      }}
                      onChange={(e) => {
                        const value = e.target.value;
                        setGitUrl(value);
                        setGitError(null);
                        setImportError(null);
                        if (desktopRuntime) {
                          setActiveSourceKind("git");
                          if (!gitNameTouchedRef.current && value.trim()) {
                            setProjectName(repoNameFromGitUrl(value));
                            setProjectNameError("");
                          }
                        }
                      }}
                      className="text-xs"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="import-repo-branch"
                      className="mb-1.5 block font-medium text-foreground text-xs"
                    >
                      Branch{" "}
                      <span className="font-normal text-muted-foreground">
                        (optional)
                      </span>
                    </label>
                    <Input
                      id="import-repo-branch"
                      type="text"
                      disabled={!desktopRuntime || isImporting}
                      placeholder="main"
                      value={gitBranch}
                      onFocus={() => {
                        if (desktopRuntime) setActiveSourceKind("git");
                      }}
                      onChange={(e) => {
                        setGitBranch(e.target.value);
                        setGitError(null);
                      }}
                      className="text-xs"
                    />
                  </div>

                  {gitError && (
                    <InlineBanner
                      kind="error"
                      title="Could not clone repository"
                      message={gitError}
                      onDismiss={() => setGitError(null)}
                    />
                  )}

                  <div className="pt-1">
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      disabled={
                        !desktopRuntime || !gitUrl.trim() || isImporting
                      }
                    >
                      {isImporting && isGitMode ? (
                        <>
                          <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                          Cloning…
                        </>
                      ) : (
                        "Clone Repository"
                      )}
                    </Button>
                  </div>
                </form>
              </article>
            </section>

            {/* Right column: Detected Project summary panel */}
            <aside
              aria-label="Detected project summary"
              className="w-full lg:w-[40%]"
            >
              <div className="rounded-xl border border-border bg-card p-6">
                <h2 className="mb-4 font-semibold text-foreground text-sm">
                  Detected Project
                </h2>

                {isGitMode ? (
                  <>
                    <div className="mb-5 flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 p-3">
                      <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground text-xs">
                        {gitUrl.trim() || "Git repository"}
                      </span>
                    </div>

                    <dl className="mb-5 divide-y divide-border/60 text-xs">
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <dt className="text-muted-foreground">Source</dt>
                        <dd className="font-medium text-foreground">
                          Git repository
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <dt className="text-muted-foreground">Branch</dt>
                        <dd className="font-mono text-foreground">
                          {gitBranch.trim() || "default"}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <dt className="text-muted-foreground">Format</dt>
                        <dd className="font-medium text-foreground">
                          LaTeX / Typst (auto)
                        </dd>
                      </div>
                    </dl>
                  </>
                ) : stagedSource ? (
                  <>
                    <div className="mb-5 flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 p-3">
                      <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground text-xs">
                        {stagedSource.displayName}
                      </span>
                      <button
                        type="button"
                        aria-label="Clear selected files"
                        onClick={() => {
                          setStagedSource(null);
                          setProjectName("");
                          setProjectNameError("");
                          setImportError(null);
                        }}
                        className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      >
                        <XIcon className="size-3.5" />
                      </button>
                    </div>

                    <dl className="mb-5 divide-y divide-border/60 text-xs">
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <dt className="text-muted-foreground">Format</dt>
                        <dd className="font-medium text-foreground">
                          {formatDisplayLabel(stagedSource.inspection.format)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <dt className="text-muted-foreground">Entry file</dt>
                        <dd className="font-mono text-foreground">
                          {stagedSource.inspection.entryFile}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <dt className="text-muted-foreground">Files</dt>
                        <dd className="font-medium text-foreground">
                          {stagedSource.inspection.fileCount}{" "}
                          {stagedSource.inspection.fileCount === 1
                            ? "file"
                            : "files"}
                        </dd>
                      </div>
                    </dl>
                  </>
                ) : (
                  <p className="mb-5 rounded-lg border border-border/60 border-dashed bg-muted/20 p-4 text-muted-foreground text-xs leading-relaxed">
                    Drop or choose a{" "}
                    <span className="font-mono text-foreground">.zip</span>{" "}
                    archive,{" "}
                    <span className="font-mono text-foreground">.tex</span> /{" "}
                    <span className="font-mono text-foreground">.typ</span>{" "}
                    files
                    {desktopRuntime ? ", or enter a Git repository URL" : ""} to
                    inspect format and entry file before importing.
                  </p>
                )}

                <div className="space-y-4 border-border/60 border-t pt-4">
                  <div>
                    <label
                      htmlFor="import-project-name"
                      className="mb-1.5 block font-medium text-foreground text-xs"
                    >
                      Project name
                    </label>
                    <Input
                      id="import-project-name"
                      type="text"
                      disabled={isImporting || (!stagedSource && !isGitMode)}
                      placeholder="my-project"
                      value={projectName}
                      onChange={(e) => {
                        if (isGitMode) gitNameTouchedRef.current = true;
                        setProjectName(e.target.value);
                        setProjectNameError("");
                      }}
                      onBlur={() => {
                        if (projectName.trim()) {
                          setProjectNameError(
                            getProjectNameError(projectName) ?? "",
                          );
                        }
                      }}
                      className="text-xs"
                    />
                    {projectNameError && (
                      <p className="mt-1 text-destructive text-xs">
                        {projectNameError}
                      </p>
                    )}
                  </div>

                  <div>
                    <span className="mb-1 block text-muted-foreground text-xs">
                      Destination
                    </span>
                    <p
                      id="import-destination-path"
                      className="truncate rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-muted-foreground text-xs"
                    >
                      {destinationPreview}
                    </p>
                  </div>

                  <NewProjectSpaceHint />
                </div>

                {importError && !gitError && (
                  <InlineBanner
                    className="mt-4"
                    kind="error"
                    title="Could not import project"
                    message={importError}
                    onDismiss={() => setImportError(null)}
                  />
                )}

                <div className="mt-6">
                  <Button
                    type="button"
                    className="w-full"
                    disabled={!canSubmit}
                    onClick={() => {
                      if (isGitMode) {
                        void handleCloneGit();
                      } else {
                        void handleImportStaged();
                      }
                    }}
                  >
                    {isImporting ? (
                      <>
                        <Loader2Icon className="mr-2 size-4 animate-spin" />
                        {isGitMode ? "Cloning repository…" : "Importing…"}
                      </>
                    ) : isGitMode ? (
                      "Clone and Open"
                    ) : (
                      "Import Project"
                    )}
                  </Button>
                </div>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </div>
  );
}
