import { useState } from "react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FlaskConicalIcon,
  FolderPlusIcon,
  Loader2Icon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InlineBanner } from "@/components/ui/inline-banner";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  SkillCategoryData,
  SkillCommandError,
  SkillEntryData,
} from "@/lib/tauri/skills";
import { cn } from "@/lib/utils";
import { InstallProgress } from "./install-progress";
import { ICON_MAP } from "./skill-category-card";
import {
  type SkillActionKind,
  useScientificSkills,
} from "./use-scientific-skills";

interface ScientificSkillsOnboardingProps {
  onClose: () => void;
}

const ACTION_ERROR_TITLES: Record<SkillActionKind, string> = {
  import: "Couldn't import skill",
  delete: "Couldn't delete skill",
  uninstall: "Couldn't uninstall skills",
};

function ErrorDetailDisclosure({
  detail,
}: {
  detail: string | null | undefined;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!detail) return null;

  return (
    <div className="mt-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex items-center gap-1 font-medium text-[11px] opacity-80 transition-opacity hover:opacity-100"
      >
        {expanded ? (
          <ChevronDownIcon className="size-3" />
        ) : (
          <ChevronRightIcon className="size-3" />
        )}
        {expanded ? "Hide technical details" : "Show technical details"}
      </button>
      {expanded && (
        <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded border border-current/20 bg-background/60 p-2 font-mono text-[10px] leading-relaxed">
          {detail}
        </pre>
      )}
    </div>
  );
}

export function ScientificSkillsOnboarding({
  onClose,
}: ScientificSkillsOnboardingProps) {
  const {
    displayCategories,
    selectedCategory,
    selectedCategoryId,
    status,
    installedSkillFolders,
    totalSkills,
    isInstalled,
    isLoadingStatus,
    isLoadingCategories,
    loadError,
    actionError,
    installState,
    isImporting,
    isUninstalling,
    deletingSkillFolder,
    selectedSkill,
    skillContent,
    isLoadingContent,
    contentError,
    selectCategory,
    retryLoad,
    startInstall,
    resetInstall,
    uninstallAll,
    importSkill,
    deleteSkill,
    retryActionError,
    dismissLoadError,
    dismissActionError,
    selectSkill,
    clearSelectedSkill,
    retrySkillContent,
  } = useScientificSkills();

  const [confirmUninstallAllOpen, setConfirmUninstallAllOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SkillEntryData | null>(null);

  const handleConfirmDeleteSkill = async () => {
    if (!deleteTarget) return;
    await deleteSkill(deleteTarget);
    setDeleteTarget(null);
  };

  // ─── Installing / Complete / Install Failed state ───
  if (installState.status !== "idle") {
    const isInstalling = installState.status === "installing";
    const isComplete = installState.status === "complete";
    const installError =
      installState.status === "install_failed" ? installState.error : null;

    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="gap-3 px-6 pt-6 pb-4 sm:max-w-md"
        >
          <button
            type="button"
            aria-label="Close"
            className="absolute top-4 right-4 z-10 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }}
          >
            <XIcon className="size-4" />
          </button>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              {isComplete ? (
                <CheckCircle2Icon className="size-5 text-foreground" />
              ) : installError ? (
                <AlertCircleIcon className="size-5 text-destructive" />
              ) : (
                <FlaskConicalIcon className="size-5 text-muted-foreground" />
              )}
              {isComplete
                ? "Installation Complete"
                : installError
                  ? "Installation Failed"
                  : "Installing Skills"}
            </DialogTitle>
            {isComplete && (
              <DialogDescription>
                {installState.result.skills_installed} scientific skills are now
                available.
              </DialogDescription>
            )}
          </DialogHeader>

          <InstallProgress
            isInstalling={isInstalling}
            isComplete={isComplete}
            error={installError?.user_message ?? null}
            logs={installState.logs}
          />

          {installError && (
            <InlineBanner
              kind="error"
              title="Installation failed"
              message={installError.user_message}
              className="rounded-lg border"
            >
              <ErrorDetailDisclosure detail={installError.technical_detail} />
            </InlineBanner>
          )}

          <div className="flex justify-end gap-2 pt-2">
            {installError && (
              <Button
                variant="outline"
                size="sm"
                onClick={resetInstall}
                className="gap-1.5"
              >
                <ChevronLeftIcon className="size-3.5" />
                Back to Skills
              </Button>
            )}
            {installError?.retryable && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void startInstall()}
                className="gap-1.5"
              >
                <RefreshCwIcon className="size-3.5" />
                Retry
              </Button>
            )}
            {(isComplete || installError) && (
              <Button size="sm" onClick={onClose}>
                {isComplete ? "Done" : "Close"}
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  // ─── Browse state — two-column layout ───
  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="flex h-[min(36rem,calc(100vh-6rem))] w-[min(56rem,calc(100vw-4rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        >
          {/* Header */}
          <DialogHeader className="shrink-0 border-border border-b px-6 py-3">
            <div className="flex items-center gap-4">
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-sm">Skills</DialogTitle>
                <DialogDescription className="mt-0.5 text-xs">
                  {isLoadingCategories ? (
                    "Loading skill catalog..."
                  ) : (
                    <>
                      {totalSkills} skills across {displayCategories.length}{" "}
                      groups - install curated scientific skills or import a
                      local Claude skill. Curated set powered by{" "}
                      <a
                        href="https://github.com/K-Dense-AI/scientific-agent-skills"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-0.5 underline decoration-border underline-offset-2 hover:text-foreground"
                      >
                        K-Dense
                        <ExternalLinkIcon className="size-2.5" />
                      </a>
                    </>
                  )}
                </DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {isLoadingStatus ? (
                  <div
                    className="flex items-center gap-2"
                    data-testid="skills-status-skeleton"
                  >
                    <Skeleton className="h-6 w-20 rounded-full" />
                    <Skeleton className="h-8 w-24" />
                  </div>
                ) : isInstalled ? (
                  <>
                    <Badge variant="secondary" className="gap-1 text-xs">
                      <CheckCircle2Icon className="size-3" />
                      {status?.skill_count} installed
                    </Badge>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void startInstall()}
                      className="gap-1.5"
                    >
                      <RefreshCwIcon className="size-3.5" />
                      Update
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setConfirmUninstallAllOpen(true)}
                      disabled={isUninstalling}
                      className="gap-1.5 text-destructive hover:text-destructive"
                    >
                      {isUninstalling ? (
                        <Loader2Icon className="size-3.5 animate-spin" />
                      ) : (
                        <Trash2Icon className="size-3.5" />
                      )}
                      Uninstall
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    onClick={() => void startInstall()}
                    className="gap-1.5"
                  >
                    <DownloadIcon className="size-3.5" />
                    Install All
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void importSkill()}
                  disabled={isImporting || isUninstalling}
                  className="gap-1.5 border-border/70 bg-muted/30 text-foreground shadow-none hover:bg-muted/60 hover:text-foreground"
                >
                  {isImporting ? (
                    <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />
                  ) : (
                    <FolderPlusIcon className="size-3.5 text-muted-foreground" />
                  )}
                  Import Skill
                </Button>
              </div>
            </div>
          </DialogHeader>

          {loadError && (
            <InlineBanner
              kind="error"
              title="Couldn't load skills"
              message={loadError.user_message}
              actionLabel={loadError.retryable ? "Retry" : undefined}
              onAction={
                loadError.retryable ? () => void retryLoad() : undefined
              }
              onDismiss={dismissLoadError}
            >
              <ErrorDetailDisclosure detail={loadError.technical_detail} />
            </InlineBanner>
          )}

          {actionError && (
            <InlineBanner
              kind="error"
              title={ACTION_ERROR_TITLES[actionError.action]}
              message={actionError.error.user_message}
              actionLabel={actionError.error.retryable ? "Retry" : undefined}
              onAction={
                actionError.error.retryable
                  ? () => void retryActionError()
                  : undefined
              }
              onDismiss={dismissActionError}
            >
              <ErrorDetailDisclosure
                detail={actionError.error.technical_detail}
              />
            </InlineBanner>
          )}

          {/* Body — sidebar + detail */}
          <div className="flex flex-1 overflow-hidden">
            {/* Category sidebar */}
            <nav className="w-64 max-w-64 shrink-0 overflow-hidden border-border border-r">
              <ScrollArea className="h-full w-full overflow-hidden [&_[data-slot=scroll-area-scrollbar]]:hidden">
                <div className="box-border flex w-full min-w-0 flex-col gap-0.5 overflow-x-hidden p-2">
                  {isLoadingCategories ? (
                    <div
                      className="space-y-2 p-1"
                      data-testid="skills-categories-skeleton"
                    >
                      {Array.from({ length: 8 }).map((_, idx) => (
                        <Skeleton
                          key={`cat-skeleton-${idx}`}
                          className="h-8 w-full rounded-lg"
                        />
                      ))}
                    </div>
                  ) : (
                    displayCategories.map((cat) => {
                      const Icon = ICON_MAP[cat.icon] || FlaskConicalIcon;
                      const isActive = selectedCategoryId === cat.id;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => selectCategory(cat.id)}
                          aria-current={isActive ? "true" : undefined}
                          className={cn(
                            "box-border grid w-full min-w-0 max-w-full grid-cols-[1rem_minmax(0,1fr)] items-center gap-2.5 overflow-hidden rounded-lg px-3 py-2 text-left text-sm transition-colors",
                            isActive
                              ? "bg-accent font-medium text-accent-foreground"
                              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                          )}
                          title={cat.name}
                        >
                          <Icon className="size-4 shrink-0" />
                          <span className="block min-w-0 truncate">
                            {cat.name}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </ScrollArea>
            </nav>

            {/* Detail panel */}
            <div className="flex flex-1 flex-col overflow-hidden">
              {isLoadingCategories ? (
                <div
                  className="space-y-4 p-6"
                  data-testid="skills-detail-skeleton"
                >
                  <div className="flex items-center gap-3">
                    <Skeleton className="size-10 rounded-xl" />
                    <div className="space-y-2">
                      <Skeleton className="h-4 w-44" />
                      <Skeleton className="h-5 w-20 rounded-full" />
                    </div>
                  </div>
                  <Separator />
                  <div className="grid grid-cols-2 gap-2">
                    {Array.from({ length: 6 }).map((_, idx) => (
                      <Skeleton
                        key={`skill-skeleton-${idx}`}
                        className="h-9 w-full rounded-lg"
                      />
                    ))}
                  </div>
                </div>
              ) : selectedCategory ? (
                <ScrollArea className="flex-1">
                  <div className="p-6">
                    <CategoryDetail
                      category={selectedCategory}
                      isInstalled={isInstalled}
                      installedSkillFolders={installedSkillFolders}
                      deletingSkillFolder={deletingSkillFolder}
                      selectedSkill={selectedSkill}
                      skillContent={skillContent}
                      isLoadingContent={isLoadingContent}
                      contentError={contentError}
                      onSelectSkill={(skill) => void selectSkill(skill)}
                      onClearSelectedSkill={clearSelectedSkill}
                      onRetrySkillContent={() => void retrySkillContent()}
                      onDeleteSkill={setDeleteTarget}
                    />
                  </div>
                </ScrollArea>
              ) : (
                <div className="flex flex-1 items-center justify-center text-muted-foreground text-sm">
                  {loadError
                    ? "Unable to load skill categories."
                    : "Select a category"}
                </div>
              )}
            </div>
          </div>

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-between border-border border-t bg-muted/20 px-6 py-2.5">
            <p className="font-mono text-[11px] text-muted-foreground">
              {status?.location ?? "~/.claude/skills/"}
            </p>
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              className="text-muted-foreground"
            >
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingSkillFolder) setDeleteTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete Skill</DialogTitle>
            <DialogDescription>
              Delete {deleteTarget?.name ?? "this skill"} from ~/.claude/skills.
              This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 font-mono text-muted-foreground text-xs">
            {deleteTarget?.folder}
          </div>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={deletingSkillFolder !== null}
              onClick={() => setDeleteTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={deletingSkillFolder !== null}
              onClick={() => void handleConfirmDeleteSkill()}
              className="gap-1.5"
            >
              {deletingSkillFolder ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <Trash2Icon className="size-3.5" />
              )}
              Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={confirmUninstallAllOpen}
        onOpenChange={(open) => {
          if (!open && !isUninstalling) setConfirmUninstallAllOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Uninstall All Skills</DialogTitle>
            <DialogDescription>
              This will delete every skill under ~/.claude/skills, including
              imported local skills. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive-tint-foreground text-xs">
            {status?.skill_count ?? 0} installed skills will be removed.
          </div>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={isUninstalling}
              onClick={() => setConfirmUninstallAllOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={isUninstalling}
              onClick={async () => {
                await uninstallAll();
                setConfirmUninstallAllOpen(false);
              }}
              className="gap-1.5"
            >
              {isUninstalling ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <Trash2Icon className="size-3.5" />
              )}
              Uninstall All
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ─── Category Detail Panel ───

function CategoryDetail({
  category,
  isInstalled,
  installedSkillFolders,
  deletingSkillFolder,
  selectedSkill,
  skillContent,
  isLoadingContent,
  contentError,
  onSelectSkill,
  onClearSelectedSkill,
  onRetrySkillContent,
  onDeleteSkill,
}: {
  category: SkillCategoryData;
  isInstalled: boolean;
  installedSkillFolders: Set<string>;
  deletingSkillFolder: string | null;
  selectedSkill: SkillEntryData | null;
  skillContent: string | null;
  isLoadingContent: boolean;
  contentError: SkillCommandError | null;
  onSelectSkill: (skill: SkillEntryData) => void;
  onClearSelectedSkill: () => void;
  onRetrySkillContent: () => void;
  onDeleteSkill: (skill: SkillEntryData) => void;
}) {
  const Icon = ICON_MAP[category.icon] || FlaskConicalIcon;

  // Viewing a specific skill
  if (selectedSkill) {
    return (
      <div>
        <button
          type="button"
          onClick={onClearSelectedSkill}
          className="mb-3 flex items-center gap-1 text-muted-foreground text-xs transition-colors hover:text-foreground"
        >
          <ChevronLeftIcon className="size-3.5" />
          {category.name}
        </button>

        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted">
            <Icon className="size-5 text-foreground" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold text-sm">{selectedSkill.name}</h3>
            <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
              {selectedSkill.folder}
            </p>
          </div>
          {installedSkillFolders.has(selectedSkill.folder) && (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Delete skill"
              className="size-8 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              disabled={deletingSkillFolder === selectedSkill.folder}
              onClick={() => onDeleteSkill(selectedSkill)}
              title="Delete skill"
            >
              {deletingSkillFolder === selectedSkill.folder ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <Trash2Icon className="size-4" />
              )}
            </Button>
          )}
        </div>

        <Separator className="my-4" />

        {isLoadingContent ? (
          <div
            className="space-y-2.5 py-2"
            data-testid="skill-content-skeleton"
          >
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : contentError ? (
          <InlineBanner
            kind="error"
            title="Couldn't load skill documentation"
            message={contentError.user_message}
            actionLabel={contentError.retryable ? "Retry" : undefined}
            onAction={contentError.retryable ? onRetrySkillContent : undefined}
            className="rounded-lg border"
          >
            <ErrorDetailDisclosure detail={contentError.technical_detail} />
          </InlineBanner>
        ) : skillContent ? (
          <div className="whitespace-pre-wrap rounded-lg border border-border/60 bg-muted/30 p-4 font-mono text-foreground/80 text-xs leading-relaxed">
            {skillContent}
          </div>
        ) : null}
      </div>
    );
  }

  // Skill list view
  return (
    <div>
      {/* Header */}
      <div className="flex items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted">
          <Icon className="size-5 text-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-sm">{category.name}</h3>
          <div className="mt-1 flex items-center gap-2">
            <Badge variant="secondary" className="text-xs">
              {category.skill_count} skills
            </Badge>
            {isInstalled && (
              <Badge variant="secondary" className="gap-1 text-xs">
                <CheckCircle2Icon className="size-3" />
                Installed
              </Badge>
            )}
          </div>
        </div>
      </div>

      <Separator className="my-4" />

      <div>
        <h4 className="mb-2 font-medium text-muted-foreground text-xs uppercase tracking-wider">
          Skills
        </h4>
        <div className="grid grid-cols-2 gap-1.5">
          {category.skills.map((skill) => {
            const canDelete = installedSkillFolders.has(skill.folder);
            const isDeleting = deletingSkillFolder === skill.folder;
            return (
              <div
                key={skill.folder}
                className="group flex min-w-0 items-center rounded-lg border border-border/60 bg-card/30 transition-colors hover:border-border hover:bg-accent/30"
              >
                <button
                  type="button"
                  onClick={() => onSelectSkill(skill)}
                  className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-sm"
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-foreground/40" />
                  <span className="min-w-0 truncate">{skill.name}</span>
                </button>
                {canDelete && (
                  <button
                    type="button"
                    aria-label={`Delete ${skill.name}`}
                    title="Delete skill"
                    disabled={isDeleting}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDeleteSkill(skill);
                    }}
                    className="mr-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-60 transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                  >
                    {isDeleting ? (
                      <Loader2Icon className="size-3.5 animate-spin" />
                    ) : (
                      <Trash2Icon className="size-3.5" />
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
