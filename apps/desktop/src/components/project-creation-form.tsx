import type { ReactNode } from "react";
import {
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
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  isStagedBrowserFilePath,
  stagedBrowserFileName,
} from "@/lib/browser-project/attachment-staging";
import { normalizeProjectName } from "@/lib/project-name";
import type { UseProjectCreationFormResult } from "@/hooks/use-project-creation-form";
import { cn } from "@/lib/utils";
import { ProjectStorageSelector } from "./project-storage-selector";

export interface ProjectCreationFormProps {
  form: UseProjectCreationFormResult;
  variant: "page" | "pane";
  namePlaceholder: string;
  idPrefix: string;
  checklist?: ReactNode;
}

function displayAttachmentName(path: string): string {
  if (isStagedBrowserFilePath(path)) {
    return stagedBrowserFileName(path);
  }
  return path.split(/[/\\]/).pop() ?? path;
}

export function ProjectCreationForm({
  form,
  variant,
  namePlaceholder,
  idPrefix,
  checklist,
}: ProjectCreationFormProps) {
  const isPage = variant === "page";
  const refFilesPanelId = `${idPrefix}-reffiles-panel`;
  const locationPanelId = `${idPrefix}-location-panel`;
  const projectNameId = `${idPrefix}-project-name`;
  const projectNameErrorId = `${projectNameId}-error`;
  const purposeId = `${idPrefix}-purpose`;

  const submitSection = (
    <>
      {form.createError && (
        <InlineBanner
          kind="error"
          title="Could not create project"
          message={form.createError}
          onDismiss={() => form.setCreateError(null)}
        />
      )}
      <Button
        type="button"
        className="w-full gap-2 rounded-xl font-semibold shadow-sm transition-all hover:shadow-md active:scale-[0.99]"
        size="lg"
        disabled={!form.canCreate || form.isCreating}
        onClick={form.handleCreate}
      >
        {form.isCreating ? (
          <>
            <Loader2Icon className="size-4 animate-spin" />
            Creating project...
          </>
        ) : form.purpose.trim() ? (
          <>
            <SparklesIcon className="size-4" />
            Create & Generate with AI
          </>
        ) : (
          "Create Project"
        )}
      </Button>
    </>
  );

  const fields = (
    <>
      {isPage && checklist}

      {/* Project name */}
      <div className={isPage ? "space-y-2.5" : "space-y-2"}>
        <div>
          <Label
            htmlFor={projectNameId}
            className="flex items-center gap-1.5 font-semibold text-sm leading-normal"
          >
            Project name
            {form.nameSuggesting && (
              <Loader2Icon className="size-3 animate-spin text-muted-foreground" />
            )}
          </Label>
          <p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
            This becomes the folder name on disk.
          </p>
        </div>
        <Input
          id={projectNameId}
          ref={form.projectNameRef}
          placeholder={namePlaceholder}
          value={form.projectName}
          aria-invalid={form.projectNameError ? true : undefined}
          aria-describedby={
            form.projectNameError ? projectNameErrorId : undefined
          }
          onChange={(e) => form.handleProjectNameChange(e.target.value)}
          onBlur={form.handleProjectNameBlur}
          className={
            isPage
              ? "rounded-xl border-border/60 bg-card/30 text-sm focus-visible:bg-card/50"
              : "text-sm"
          }
        />
        {form.projectNameError && (
          <p
            id={projectNameErrorId}
            role="alert"
            className="text-destructive-text text-xs"
          >
            {form.projectNameError}
          </p>
        )}
      </div>

      {/* Purpose */}
      <div className={isPage ? "space-y-2.5" : "space-y-2"}>
        <div>
          <Label
            htmlFor={purposeId}
            className="block font-semibold text-sm leading-normal"
          >
            What are you writing?
          </Label>
          <p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
            Describe your document and Claude will generate tailored content.
          </p>
        </div>
        <Textarea
          id={purposeId}
          ref={form.textareaRef}
          placeholder="e.g., A research paper on transformer architectures for protein structure prediction, targeting NeurIPS 2025..."
          value={form.purpose}
          onChange={(e) => form.setPurpose(e.target.value)}
          rows={isPage ? 4 : 3}
          className={cn(
            "resize-none text-sm leading-relaxed placeholder:text-muted-foreground",
            isPage &&
              "rounded-xl border-border/60 bg-card/30 focus-visible:bg-card/50",
          )}
        />
      </div>

      {!isPage && checklist}

      {/* Collapsible sections */}
      <div className="divide-y divide-border/40 overflow-hidden rounded-xl border border-border/60 bg-card/30">
        {/* Reference files */}
        <div>
          <button
            type="button"
            aria-expanded={form.refFilesOpen}
            aria-controls={refFilesPanelId}
            onClick={() => form.setRefFilesOpen(!form.refFilesOpen)}
            className={cn(
              "flex w-full items-center gap-3 px-4 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              isPage ? "py-3" : "py-2.5",
            )}
          >
            <div
              className={cn(
                "flex shrink-0 items-center justify-center bg-muted/50",
                isPage ? "size-7 rounded-lg" : "size-6 rounded-md",
              )}
            >
              <FileTextIcon
                className={cn(
                  "text-muted-foreground",
                  isPage ? "size-3.5" : "size-3",
                )}
              />
            </div>
            <div className="min-w-0 flex-1">
              <span className="font-medium text-sm">Reference files</span>
              {form.attachments.length > 0 && (
                <span className="ml-2 inline-flex items-center justify-center rounded-full bg-primary/15 px-1.5 py-0.5 font-semibold text-[10px] text-primary leading-none">
                  {form.attachments.length}
                </span>
              )}
            </div>
            <ChevronDownIcon
              className={cn(
                "size-4 text-muted-foreground transition-transform duration-200",
                form.refFilesOpen && "rotate-180",
              )}
            />
          </button>
          {form.refFilesOpen && (
            <div
              id={refFilesPanelId}
              className={
                isPage ? "space-y-3 px-4 pb-4" : "space-y-2.5 px-4 pb-3"
              }
            >
              {form.attachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {form.attachments.map((path) => {
                    const fileName = displayAttachmentName(path);
                    return (
                      <div
                        key={path}
                        className="flex items-center gap-1.5 rounded-lg border border-border/50 bg-muted/40 py-1 pr-1.5 pl-2.5 text-xs transition-colors hover:bg-muted/60"
                      >
                        <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" />
                        <span
                          className={cn(
                            "truncate text-foreground/80",
                            isPage ? "max-w-[140px]" : "max-w-30",
                          )}
                        >
                          {fileName}
                        </span>
                        <button
                          type="button"
                          aria-label={`Remove ${fileName}`}
                          onClick={() => form.handleRemoveAttachment(path)}
                          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-text"
                        >
                          <XIcon className="size-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              <button
                type="button"
                onClick={form.handleAddAttachments}
                className={cn(
                  "flex w-full flex-col items-center rounded-lg border border-dashed transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isPage ? "gap-2 p-4" : "gap-1.5 p-3",
                  form.isDragOver
                    ? isPage
                      ? "scale-[1.01] border-primary bg-primary/5"
                      : "border-primary bg-primary/5"
                    : "border-border/60 hover:border-border hover:bg-muted/20",
                )}
              >
                {form.isDragOver ? (
                  <>
                    <UploadIcon
                      className={cn(
                        "text-primary",
                        isPage ? "size-5" : "size-4",
                      )}
                    />
                    <span className="font-medium text-primary text-xs">
                      Drop to add
                    </span>
                  </>
                ) : (
                  <>
                    <UploadIcon
                      className={cn(
                        "text-muted-foreground",
                        isPage ? "size-5" : "size-4",
                      )}
                    />
                    <div className="text-center">
                      <span className="text-muted-foreground text-xs">
                        Drag & drop or{" "}
                      </span>
                      <span className="font-medium text-foreground/70 text-xs underline decoration-border underline-offset-2">
                        browse files
                      </span>
                    </div>
                    {isPage && (
                      <span className="text-[10px] text-muted-foreground">
                        PDF, TEX, BIB, images, or data files
                      </span>
                    )}
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        {/* Project location / browser storage selector */}
        {form.browserPreview ? (
          <ProjectStorageSelector
            storageMode={form.storageMode}
            onStorageModeChange={form.handleStorageModeChange}
            projectName={form.projectName}
            linkedFolder={form.linkedFolder}
            onChooseLinkedFolder={form.handleChooseFolder}
            compact={!isPage}
          />
        ) : (
          <div>
            <button
              type="button"
              aria-expanded={form.locationOpen}
              aria-controls={locationPanelId}
              onClick={() => form.setLocationOpen(!form.locationOpen)}
              className={cn(
                "flex w-full items-center gap-3 px-4 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                isPage ? "py-3" : "py-2.5",
              )}
            >
              <div
                className={cn(
                  "flex shrink-0 items-center justify-center bg-muted/50",
                  isPage ? "size-7 rounded-lg" : "size-6 rounded-md",
                )}
              >
                <MapPinIcon
                  className={cn(
                    "text-muted-foreground",
                    isPage ? "size-3.5" : "size-3",
                  )}
                />
              </div>
              <div className="min-w-0 flex-1">
                <span className="font-medium text-sm">Project location</span>
              </div>
              {!form.locationOpen &&
                form.projectFolder &&
                form.projectName.trim() && (
                  <span
                    className={cn(
                      "min-w-0 truncate rounded-md bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground",
                      isPage ? "max-w-[180px]" : "max-w-35",
                    )}
                  >
                    .../{form.projectFolder.split(/[/\\]/).pop()}/
                    {normalizeProjectName(form.projectName)}
                  </span>
                )}
              <ChevronDownIcon
                className={cn(
                  "size-4 text-muted-foreground transition-transform duration-200",
                  form.locationOpen && "rotate-180",
                )}
              />
            </button>
            {form.locationOpen && (
              <div
                id={locationPanelId}
                className={
                  isPage ? "space-y-2.5 px-4 pb-4" : "space-y-2 px-4 pb-3"
                }
              >
                <div className="flex items-center gap-2">
                  <p className="min-w-0 flex-1 truncate rounded-md bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                    {form.projectFolder
                      ? `${form.projectFolder}/${normalizeProjectName(form.projectName) || "..."}`
                      : "Choose a location"}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 gap-1.5 rounded-lg border-border/60"
                    onClick={form.handleChooseFolder}
                  >
                    <FolderOpenIcon className="size-3.5" />
                    {form.projectFolder ? "Change" : "Choose"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );

  if (isPage) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[520px] space-y-4 px-6 py-10">
          {fields}
          {/* Create button */}
          <div className="space-y-3 pt-1">{submitSection}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-[23rem] shrink-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-4 p-5">{fields}</div>
      </div>

      {/* Create button — sticky footer */}
      <div className="shrink-0 space-y-3 border-border/60 border-t px-5 py-4">
        {submitSection}
      </div>
    </div>
  );
}
