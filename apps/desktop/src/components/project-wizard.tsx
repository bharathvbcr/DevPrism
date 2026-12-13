import { useState, useCallback, useEffect, useRef } from "react";
import { pickProjectFolder, pickProjectFiles } from "@/lib/platform-dialog";
import { isTauri } from "@/lib/runtime/is-tauri";
import { listenWebviewDragDrop } from "@/lib/runtime/webview-drag-drop";
import {
  FSA_SCHEME,
  isBrowserProjectPath,
  OPFS_SCHEME,
} from "@/lib/browser-project/constants";
import { getPersistedFsaFolderName } from "@/lib/browser-project/fsa-persistence";
import {
  collectBrowserDropFiles,
  hasBrowserFileDrag,
} from "@/lib/browser-project/drag-drop";
import { stageBrowserFile } from "@/lib/browser-project/attachment-staging";
import { toast } from "sonner";
import {
  ArrowLeftIcon,
  FolderOpenIcon,
  PaperclipIcon,
  XIcon,
  SparklesIcon,
  UploadIcon,
  ChevronDownIcon,
  FileTextIcon,
  MapPinIcon,
  Loader2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineBanner } from "@/components/ui/inline-banner";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { useProjectStore } from "@/stores/project-store";
import { useDocumentStore } from "@/stores/document-store";
import { createDirectory, join } from "@/lib/tauri/fs";
import {
  setupNewProjectInSpace,
  formatNewProjectSetupToast,
} from "@/lib/space-project";
import { getTemplateById } from "@/lib/template-registry";
import { TemplateGallery } from "@/components/template-gallery";
import {
  createTemplateProject,
  ProjectFolderExistsError,
} from "@/lib/project-create";
import { getProjectNameError, normalizeProjectName } from "@/lib/project-name";
import { useSettingsStore } from "@/stores/settings-store";
import { canUseAiAssist, suggestProjectName } from "@/lib/ai-assist";
import { useSpacesStore } from "@/stores/spaces-store";
import {
  inferSpaceKind,
  spaceKindLabel,
  bundledSkillsForKind,
} from "@/lib/space-features";
import { masterFileNameForKind } from "@/lib/space-master";
import { cn } from "@/lib/utils";
import { WizardSetupChecklist } from "./wizard-setup-checklist";

function WizardOnboardingStep({ step }: { step: 1 | 2 }) {
  const launchedFromOnboarding = useSetupFlowStore(
    (s) => s.launchedFromOnboarding,
  );
  if (!launchedFromOnboarding) return null;
  return (
    <div
      className="shrink-0 border-primary/20 border-b bg-primary/5 px-4 py-2 text-center text-muted-foreground text-xs"
      role="status"
    >
      <span className="font-medium text-foreground">Step {step} of 2</span>
      {" — "}
      {step === 1 ? "Choose how to start" : "Create your project"}
    </div>
  );
}

// ─── Helpers ───

function NewProjectSpaceHint({ className }: { className?: string }) {
  const activeSpaceId = useSpacesStore((s) => s.activeSpaceId);
  const spaces = useSpacesStore((s) => s.spaces);
  const space = spaces.find((s) => s.id === activeSpaceId) ?? null;
  if (!space) return null;

  const kind = inferSpaceKind(space);
  const skills = bundledSkillsForKind(kind);
  const master = kind !== "general" ? masterFileNameForKind(kind) : null;

  const details: string[] = [`added to ${space.name}`];
  if (skills?.length) {
    details.push(`install ${skills.join(", ")} skills`);
  }
  if (master) {
    details.push(`create ${master}`);
  }

  return (
    <div
      className={cn(
        "rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-muted-foreground text-xs leading-relaxed",
        className,
      )}
    >
      <span className="font-medium text-foreground">
        {spaceKindLabel(kind)} space active —{" "}
      </span>
      New projects will be {details.join(" · ")}.
    </div>
  );
}

// ─── Wizard Component ───

export type CreationMode = "template" | "scratch";
export type WizardMode = CreationMode;

interface ProjectWizardProps {
  mode: WizardMode;
  onBack: () => void;
  onSelectMode?: (mode: CreationMode) => void;
  onOpenSettings?: () => void;
}

export function ProjectWizard({
  mode,
  onBack,
  onSelectMode,
  onOpenSettings,
}: ProjectWizardProps) {
  // ── Template mode: the primary creation surface ──
  // The gallery is inline; picking a template opens a single TemplatePreview
  // dialog that hosts preview + name + location together (no extra steps).
  // "Start blank" keeps the scratch path one click away without an
  // intermediate chooser screen.
  if (mode === "template") {
    return (
      <div className="flex h-full flex-col bg-background">
        <div className="flex h-[calc(48px+var(--titlebar-height))] shrink-0 items-center gap-3 border-border/60 border-b px-4 pt-[var(--titlebar-height)]">
          <Button
            variant="ghost"
            size="icon"
            className="size-7 rounded-lg"
            onClick={onBack}
            aria-label="Back to projects"
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
          <span className="font-semibold text-sm">Create New Project</span>
          {onSelectMode && (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto gap-1.5 text-muted-foreground hover:text-foreground"
              onClick={() => onSelectMode("scratch")}
            >
              <FileTextIcon className="size-3.5" />
              Start blank instead
            </Button>
          )}
        </div>
        <WizardOnboardingStep step={2} />
        <NewProjectSpaceHint className="mx-4 mt-3 shrink-0" />
        <WizardSetupChecklist
          className="mx-4 mt-3 shrink-0"
          onOpenSettings={onOpenSettings}
        />
        <div className="flex-1 overflow-hidden">
          <TemplateGallery onOpenSettings={onOpenSettings} />
        </div>
      </div>
    );
  }

  // ── Scratch mode: inline details form ──
  return <ScratchForm onBack={onBack} onOpenSettings={onOpenSettings} />;
}

// ─── Scratch mode form (no template preview) ───

function ScratchForm({
  onBack,
  onOpenSettings,
}: {
  onBack: () => void;
  onOpenSettings?: () => void;
}) {
  const [purpose, setPurpose] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [projectFolder, setProjectFolder] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [projectNameError, setProjectNameError] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [refFilesOpen, setRefFilesOpen] = useState(false);
  const [locationOpen, setLocationOpen] = useState(false);

  const projectNameRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // ── AI-suggested project name (from purpose) ──
  const aiNaming = useSettingsStore((s) => s.aiNaming);
  const [nameSuggesting, setNameSuggesting] = useState(false);
  const nameTouchedRef = useRef(false);
  const nameSuggestDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const nameSuggestRequestRef = useRef(0);

  const addRecentProject = useProjectStore((s) => s.addRecentProject);
  const lastProjectFolder = useProjectStore((s) => s.lastProjectFolder);
  const setLastProjectFolder = useProjectStore((s) => s.setLastProjectFolder);
  const openProject = useDocumentStore((s) => s.openProject);
  const [linkedFolderName, setLinkedFolderName] = useState<string | null>(null);

  const template = getTemplateById("blank")!;
  const isBrowserRuntime = !isTauri();
  const isOpfsLocation =
    projectFolder === OPFS_SCHEME || projectFolder === "opfs:";
  const isFsaLocation = Boolean(projectFolder?.startsWith(FSA_SCHEME));

  useEffect(() => {
    const timer = setTimeout(() => projectNameRef.current?.focus(), 100);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (projectFolder) return;
    if (!isTauri()) {
      if (
        lastProjectFolder &&
        (lastProjectFolder === OPFS_SCHEME ||
          lastProjectFolder.startsWith(FSA_SCHEME))
      ) {
        setProjectFolder(lastProjectFolder);
      } else {
        setProjectFolder(OPFS_SCHEME);
      }
      return;
    }
    if (lastProjectFolder && !isBrowserProjectPath(lastProjectFolder)) {
      setProjectFolder(lastProjectFolder);
    } else {
      void import("@tauri-apps/api/path")
        .then(({ homeDir }) => homeDir())
        .then((home) => join(home, "Documents", "DevPrism"))
        .then(async (dir) => {
          await createDirectory(dir).catch(() => {});
          setProjectFolder(dir);
        })
        .catch((err) =>
          console.warn("Failed to resolve default project folder:", err),
        );
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!projectFolder?.startsWith(FSA_SCHEME)) {
      setLinkedFolderName(null);
      return;
    }
    const id = projectFolder.slice(FSA_SCHEME.length).split("/")[0];
    if (!id) {
      setLinkedFolderName(null);
      return;
    }
    let cancelled = false;
    void getPersistedFsaFolderName(id).then((name) => {
      if (!cancelled) setLinkedFolderName(name);
    });
    return () => {
      cancelled = true;
    };
  }, [projectFolder]);

  // ── Debounced AI name suggestion from the purpose text ──
  // Only prefills while the user has not manually edited the name field.
  useEffect(() => {
    if (nameSuggestDebounceRef.current) {
      clearTimeout(nameSuggestDebounceRef.current);
    }

    if (!aiNaming || !canUseAiAssist()) return;
    if (nameTouchedRef.current) return;

    const goal = purpose.trim();
    if (goal.length < 12) return;

    nameSuggestDebounceRef.current = setTimeout(() => {
      const id = ++nameSuggestRequestRef.current;
      setNameSuggesting(true);
      void suggestProjectName(goal)
        .then((suggested) => {
          if (id !== nameSuggestRequestRef.current) return;
          if (nameTouchedRef.current) return;
          const normalized = normalizeProjectName(suggested);
          if (normalized) {
            setProjectName(normalized);
            setProjectNameError("");
          }
        })
        .catch(() => {
          // Passive/background AI: fail silently.
        })
        .finally(() => {
          if (id === nameSuggestRequestRef.current) setNameSuggesting(false);
        });
    }, 800);

    return () => {
      if (nameSuggestDebounceRef.current) {
        clearTimeout(nameSuggestDebounceRef.current);
      }
    };
  }, [purpose, aiNaming]);

  const handleChooseFolder = useCallback(async () => {
    const selected = await pickProjectFolder({
      title: "Choose Location for New Project",
    });
    if (selected) {
      setProjectFolder(selected);
      setLastProjectFolder(selected);
    }
  }, [setLastProjectFolder]);

  const handleAddAttachments = useCallback(async () => {
    const selected = await pickProjectFiles({
      multiple: true,
      title: "Add Reference Files",
    });
    if (selected) {
      setAttachments((prev) => [
        ...prev,
        ...selected.filter((p) => !prev.includes(p)),
      ]);
    }
  }, []);

  const handleRemoveAttachment = (path: string) => {
    setAttachments((prev) => prev.filter((p) => p !== path));
  };

  // Drag-drop
  useEffect(() => {
    const unlistenNative = listenWebviewDragDrop((event) => {
      const { type } = event.payload;
      if (type === "enter") {
        setIsDragOver(true);
        setRefFilesOpen(true);
      } else if (type === "drop") {
        setIsDragOver(false);
        const paths = (event.payload as { paths: string[] }).paths;
        if (paths?.length > 0) {
          setAttachments((prev) => [
            ...prev,
            ...paths.filter((p) => !prev.includes(p)),
          ]);
        }
      } else if (type === "leave") {
        setIsDragOver(false);
      }
    });

    const onDragOver = (event: DragEvent) => {
      if (!hasBrowserFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      setIsDragOver(true);
      setRefFilesOpen(true);
    };
    const onDragLeave = () => setIsDragOver(false);
    const onDrop = (event: DragEvent) => {
      if (isTauri() || !hasBrowserFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      setIsDragOver(false);
      void collectBrowserDropFiles(event.dataTransfer!).then((items) => {
        if (items.length === 0) return;
        setAttachments((prev) => [
          ...prev,
          ...items
            .map((item) => stageBrowserFile(item.file))
            .filter((p) => !prev.includes(p)),
        ]);
      });
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    return () => {
      unlistenNative();
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  const handleCreate = async () => {
    const name = normalizeProjectName(projectName);
    const nameError = getProjectNameError(projectName);
    if (!template || !projectFolder || nameError) {
      setProjectNameError(nameError ?? "");
      return;
    }
    setIsCreating(true);
    setCreateError(null);

    try {
      const { projectPath, mainTexPath } = await createTemplateProject({
        projectFolder,
        projectName: name,
        template,
        attachments,
        purpose,
      });

      setLastProjectFolder(projectFolder);
      const setup = await setupNewProjectInSpace(projectPath, {
        mainTexPath,
      });
      addRecentProject(projectPath);
      await openProject(projectPath);
      useSetupFlowStore.getState().completeOnboarding();
      const toastMsg = formatNewProjectSetupToast(setup, "Project created");
      toast.success(toastMsg);
    } catch (err) {
      if (err instanceof ProjectFolderExistsError) {
        setProjectNameError(err.message);
        return;
      }
      console.error("Failed to create project:", err);
      setCreateError(
        err instanceof Error ? err.message : "Could not create the project.",
      );
    } finally {
      setIsCreating(false);
    }
  };

  const normalizedName = normalizeProjectName(projectName);
  const browserStorageBase = isFsaLocation
    ? (linkedFolderName ?? "Linked folder")
    : "Browser storage";
  const browserTargetPreview = normalizedName
    ? `${browserStorageBase} / ${normalizedName}`
    : browserStorageBase;

  const canCreate = Boolean(
    template && projectFolder && !getProjectNameError(projectName),
  );

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Header */}
      <div className="flex h-[calc(48px+var(--titlebar-height))] shrink-0 items-center gap-3 border-border/60 border-b px-4 pt-[var(--titlebar-height)]">
        <Button
          variant="ghost"
          size="icon"
          className="size-7 rounded-lg"
          onClick={onBack}
          aria-label="Back"
        >
          <ArrowLeftIcon className="size-4" />
        </Button>
        <span className="font-semibold text-sm">New Document</span>
      </div>
      <WizardOnboardingStep step={2} />

      {/* Form */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[520px] space-y-4 px-6 py-10">
          <WizardSetupChecklist onOpenSettings={onOpenSettings} />
          {/* Project name */}
          <div className="space-y-2.5">
            <div>
              <span className="flex items-center gap-1.5 font-semibold text-sm">
                Project name
                {nameSuggesting && (
                  <Loader2Icon className="size-3 animate-spin text-muted-foreground" />
                )}
              </span>
              <p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
                {isBrowserRuntime && isOpfsLocation
                  ? "This names your project in browser storage."
                  : "This becomes the folder name on disk."}
              </p>
            </div>
            <Input
              ref={projectNameRef}
              placeholder="e.g., flashvid-paper"
              value={projectName}
              onChange={(e) => {
                nameTouchedRef.current = true;
                setProjectName(e.target.value);
                setProjectNameError("");
              }}
              onBlur={() =>
                setProjectNameError(getProjectNameError(projectName) ?? "")
              }
              className="rounded-xl border-border/60 bg-card/30 text-sm focus-visible:bg-card/50"
            />
            {projectNameError && (
              <p className="text-destructive text-xs">{projectNameError}</p>
            )}
          </div>

          {/* Purpose */}
          <div className="space-y-2.5">
            <div>
              <span className="font-semibold text-sm">
                What are you writing?
              </span>
              <p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
                Describe your document and Claude will generate tailored
                content.
              </p>
            </div>
            <Textarea
              ref={textareaRef}
              placeholder="e.g., A research paper on transformer architectures for protein structure prediction, targeting NeurIPS 2025..."
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              rows={4}
              className="resize-none rounded-xl border-border/60 bg-card/30 text-sm leading-relaxed placeholder:text-muted-foreground focus-visible:bg-card/50"
            />
          </div>

          {/* Collapsible sections */}
          <div className="divide-y divide-border/40 overflow-hidden rounded-xl border border-border/60 bg-card/30">
            {/* Reference files */}
            <div>
              <button
                type="button"
                aria-expanded={refFilesOpen}
                aria-controls="wizard-reffiles-panel"
                onClick={() => setRefFilesOpen(!refFilesOpen)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/50">
                  <FileTextIcon className="size-3.5 text-muted-foreground" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-sm">Reference files</span>
                  {attachments.length > 0 && (
                    <span className="ml-2 inline-flex items-center justify-center rounded-full bg-primary/15 px-1.5 py-0.5 font-semibold text-[10px] text-primary leading-none">
                      {attachments.length}
                    </span>
                  )}
                </div>
                <ChevronDownIcon
                  className={`size-4 text-muted-foreground transition-transform duration-200 ${refFilesOpen ? "rotate-180" : ""}`}
                />
              </button>
              {refFilesOpen && (
                <div id="wizard-reffiles-panel" className="space-y-3 px-4 pb-4">
                  {attachments.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {attachments.map((path) => (
                        <div
                          key={path}
                          className="flex items-center gap-1.5 rounded-lg border border-border/50 bg-muted/40 py-1 pr-1.5 pl-2.5 text-xs transition-colors hover:bg-muted/60"
                        >
                          <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" />
                          <span className="max-w-[140px] truncate text-foreground/80">
                            {path.split(/[/\\]/).pop()}
                          </span>
                          <button
                            type="button"
                            aria-label={`Remove ${path.split(/[/\\]/).pop()}`}
                            onClick={() => handleRemoveAttachment(path)}
                            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                          >
                            <XIcon className="size-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={handleAddAttachments}
                    className={`flex w-full flex-col items-center gap-2 rounded-lg border border-dashed p-4 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      isDragOver
                        ? "scale-[1.01] border-primary bg-primary/5"
                        : "border-border/60 hover:border-border hover:bg-muted/20"
                    }`}
                  >
                    {isDragOver ? (
                      <>
                        <UploadIcon className="size-5 text-primary" />
                        <span className="font-medium text-primary text-xs">
                          Drop to add
                        </span>
                      </>
                    ) : (
                      <>
                        <UploadIcon className="size-5 text-muted-foreground" />
                        <div className="text-center">
                          <span className="text-muted-foreground text-xs">
                            Drag & drop or{" "}
                          </span>
                          <span className="font-medium text-foreground/70 underline decoration-border underline-offset-2">
                            browse files
                          </span>
                        </div>
                        <span className="text-[10px] text-muted-foreground">
                          PDF, TEX, BIB, images, or data files
                        </span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Project location */}
            <div>
              {isBrowserRuntime ? (
                <div className="flex w-full items-center justify-between gap-2 px-4 py-3">
                  <button
                    type="button"
                    aria-expanded={locationOpen}
                    aria-controls="wizard-location-panel"
                    onClick={() => setLocationOpen(!locationOpen)}
                    className="flex shrink-0 items-center gap-3 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/50">
                      <MapPinIcon className="size-3.5 text-muted-foreground" />
                    </div>
                    <span className="whitespace-nowrap font-medium text-sm">
                      Project location
                    </span>
                  </button>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-border/60 bg-muted/50 px-2 py-0.5 font-medium text-[11px] text-foreground/80">
                      {isFsaLocation ? "Linked folder" : "In-browser storage"}
                    </span>
                    {!locationOpen && (
                      <span
                        className="min-w-0 truncate font-mono text-[11px] text-muted-foreground"
                        title={browserTargetPreview}
                      >
                        {browserTargetPreview}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleChooseFolder()}
                      className="shrink-0 whitespace-nowrap font-medium text-foreground/80 text-xs transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {isFsaLocation ? "Change folder" : "Link folder"}
                    </button>
                    <button
                      type="button"
                      aria-label="Toggle project location details"
                      aria-expanded={locationOpen}
                      aria-controls="wizard-location-panel"
                      onClick={() => setLocationOpen(!locationOpen)}
                      className="shrink-0 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ChevronDownIcon
                        className={`size-4 transition-transform duration-200 ${locationOpen ? "rotate-180" : ""}`}
                      />
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  aria-expanded={locationOpen}
                  aria-controls="wizard-location-panel"
                  onClick={() => setLocationOpen(!locationOpen)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/50">
                    <MapPinIcon className="size-3.5 text-muted-foreground" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-sm">
                      Project location
                    </span>
                  </div>
                  {!locationOpen && projectFolder && projectName.trim() && (
                    <span className="min-w-0 max-w-[180px] truncate rounded-md bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                      .../{projectFolder.split(/[/\\]/).pop()}/
                      {normalizeProjectName(projectName)}
                    </span>
                  )}
                  <ChevronDownIcon
                    className={`size-4 text-muted-foreground transition-transform duration-200 ${locationOpen ? "rotate-180" : ""}`}
                  />
                </button>
              )}
              {locationOpen && (
                <div
                  id="wizard-location-panel"
                  className="space-y-2.5 px-4 pb-4"
                >
                  <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 truncate rounded-md bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                      {isBrowserRuntime
                        ? browserTargetPreview
                        : projectFolder
                          ? `${projectFolder}/${normalizeProjectName(projectName) || "..."}`
                          : "Choose a location"}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="shrink-0 gap-1.5 rounded-lg border-border/60"
                      onClick={handleChooseFolder}
                    >
                      <FolderOpenIcon className="size-3.5" />
                      {isBrowserRuntime
                        ? isFsaLocation
                          ? "Change folder"
                          : "Link folder"
                        : projectFolder
                          ? "Change"
                          : "Choose"}
                    </Button>
                  </div>
                  {isBrowserRuntime && isFsaLocation && (
                    <button
                      type="button"
                      onClick={() => {
                        setProjectFolder(OPFS_SCHEME);
                        setLastProjectFolder(OPFS_SCHEME);
                      }}
                      className="font-medium text-muted-foreground text-xs underline decoration-border underline-offset-2 transition-colors hover:text-foreground"
                    >
                      Switch back to in-browser storage
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Create button */}
          <div className="space-y-3 pt-1">
            {createError && (
              <InlineBanner
                kind="error"
                title="Could not create project"
                message={createError}
                onDismiss={() => setCreateError(null)}
              />
            )}
            <Button
              className="w-full gap-2 rounded-xl font-semibold shadow-sm transition-all hover:shadow-md active:scale-[0.99]"
              size="lg"
              disabled={!canCreate || isCreating}
              onClick={handleCreate}
            >
              {isCreating ? (
                <>
                  <Loader2Icon className="size-4 animate-spin" />
                  Creating project...
                </>
              ) : purpose.trim() ? (
                <>
                  <SparklesIcon className="size-4" />
                  Create & Generate with AI
                </>
              ) : (
                "Create Project"
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
