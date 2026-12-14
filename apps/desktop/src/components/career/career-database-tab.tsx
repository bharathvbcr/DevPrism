import { useEffect, useMemo, useState } from "react";
import {
  CheckIcon,
  FileUpIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UserRoundIcon,
  BriefcaseIcon,
  BookOpenIcon,
  SparklesIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import {
  backfillBlockEmbeddings,
  createEmptyBlock,
  createEmptyPersona,
  isSeededPersonaId,
} from "@/lib/career";
import { CAREER_COPY } from "@/lib/career/copy";
import { useCareerStore } from "@/stores/career-store";
import { BlockEditor } from "./block-editor";
import { PersonaEditor } from "./persona-editor";
import { ResumeImportWizard } from "./resume-import-wizard";
import { IngestProgressList, type IngestProgressItem } from "./ingest-progress";

type DatabasePane = "blocks" | "personas";

export function CareerDatabaseTab() {
  const blocks = useCareerStore((s) => s.blocks);
  const personas = useCareerStore((s) => s.personas);
  const selectedBlockId = useCareerStore((s) => s.selectedBlockId);
  const selectedPersonaId = useCareerStore((s) => s.selectedPersonaId);
  const setSelectedBlockId = useCareerStore((s) => s.setSelectedBlockId);
  const setSelectedPersonaId = useCareerStore((s) => s.setSelectedPersonaId);
  const saveBlock = useCareerStore((s) => s.saveBlock);
  const removeBlock = useCareerStore((s) => s.removeBlock);
  const savePersona = useCareerStore((s) => s.savePersona);
  const removePersona = useCareerStore((s) => s.removePersona);
  const blocksMissingEmbeddings = useCareerStore(
    (s) => s.blocksMissingEmbeddings,
  );
  const refreshMissingBlockEmbeddings = useCareerStore(
    (s) => s.refreshMissingBlockEmbeddings,
  );
  const saving = useCareerStore((s) => s.saving);
  const setActiveTab = useCareerStore((s) => s.setActiveTab);
  const resumeImportRequested = useCareerStore((s) => s.resumeImportRequested);
  const acknowledgeResumeImportRequest = useCareerStore(
    (s) => s.acknowledgeResumeImportRequest,
  );

  const [pane, setPane] = useState<DatabasePane>("blocks");
  const [importOpen, setImportOpen] = useState(false);
  const [embeddingBusy, setEmbeddingBusy] = useState(false);
  const [embedProgress, setEmbedProgress] = useState<IngestProgressItem[]>([]);
  const [pendingDeleteBlock, setPendingDeleteBlock] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [pendingDeletePersona, setPendingDeletePersona] = useState<{
    id: string;
    label: string;
  } | null>(null);

  useEffect(() => {
    if (!resumeImportRequested) return;
    setPane("blocks");
    setImportOpen(true);
    acknowledgeResumeImportRequest();
  }, [resumeImportRequested, acknowledgeResumeImportRequest]);

  const selectedBlock = useMemo(
    () => blocks.find((b) => b.id === selectedBlockId) ?? null,
    [blocks, selectedBlockId],
  );
  const selectedPersona = useMemo(
    () => personas.find((p) => p.id === selectedPersonaId) ?? null,
    [personas, selectedPersonaId],
  );

  const handleNewBlock = async () => {
    const block = createEmptyBlock({
      title: "New role",
      org: "",
    });
    try {
      await saveBlock(block);
      toast.success("Block created");
    } catch {
      toast.error("Failed to create block");
    }
  };

  const handleDeleteBlock = async (id: string) => {
    try {
      await removeBlock(id);
      setPendingDeleteBlock(null);
      toast.success("Block deleted");
    } catch {
      toast.error("Failed to delete block");
    }
  };

  const handleEmbedAllBlocks = async () => {
    setEmbeddingBusy(true);
    const id = "embed-all";
    setEmbedProgress([
      { id, label: CAREER_COPY.indexExperienceAction, status: "active" },
    ]);
    try {
      const out = await backfillBlockEmbeddings({
        onProcessingProgress: (progress) => {
          setEmbedProgress([
            {
              id,
              label: progress.itemLabel ?? CAREER_COPY.indexExperienceAction,
              status: "active",
              progress,
            },
          ]);
        },
      });
      if (out.deferred) {
        setEmbedProgress([
          {
            id,
            label: CAREER_COPY.indexExperienceAction,
            status: "deferred",
            error: CAREER_COPY.indexDeferredToast,
          },
        ]);
        toast.error(CAREER_COPY.indexDeferredToast);
      } else if (out.embedded === 0) {
        setEmbedProgress([
          {
            id,
            label: CAREER_COPY.indexExperienceAction,
            status: "done",
            progress: {
              phase: "done",
              current: 1,
              total: 1,
              detail: CAREER_COPY.indexAllUpToDate,
            },
          },
        ]);
        toast.message(CAREER_COPY.indexAllUpToDate);
      } else {
        const summary = CAREER_COPY.indexUpdatedCount(out.embedded, "block");
        setEmbedProgress([
          {
            id,
            label: CAREER_COPY.indexExperienceAction,
            status: "done",
            progress: {
              phase: "done",
              current: out.embedded,
              total: out.embedded,
              chunks: out.embedded,
              detail: summary,
            },
          },
        ]);
        toast.success(summary);
      }
      await refreshMissingBlockEmbeddings();
    } catch (err) {
      setEmbedProgress([
        {
          id,
          label: CAREER_COPY.indexExperienceAction,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        },
      ]);
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setEmbeddingBusy(false);
    }
  };

  const handleNewPersona = async () => {
    const persona = createEmptyPersona();
    try {
      await savePersona(persona);
      toast.success("Persona created");
    } catch {
      toast.error("Failed to create persona");
    }
  };

  const handleDeletePersona = async (id: string) => {
    if (isSeededPersonaId(id)) {
      toast.error("Built-in personas cannot be deleted");
      return;
    }
    try {
      await removePersona(id);
      setPendingDeletePersona(null);
      toast.success("Persona deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-full min-h-0 gap-4">
      <aside className="flex w-64 shrink-0 flex-col gap-2">
        <div className="flex gap-1 rounded-lg bg-muted p-1">
          <button
            type="button"
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 font-medium text-xs transition-colors",
              pane === "blocks"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setPane("blocks")}
          >
            <BriefcaseIcon className="size-3.5" />
            Blocks
          </button>
          <button
            type="button"
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 font-medium text-xs transition-colors",
              pane === "personas"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setPane("personas")}
          >
            <UserRoundIcon className="size-3.5" />
            Personas
          </button>
        </div>

        {pane === "blocks" ? (
          <>
            <div className="flex gap-1">
              <Button
                size="sm"
                variant="outline"
                className="flex-1 gap-1"
                onClick={() => void handleNewBlock()}
                disabled={saving}
              >
                <PlusIcon className="size-3.5" />
                New
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="gap-1"
                onClick={() => setImportOpen(true)}
              >
                <FileUpIcon className="size-3.5" />
                Import
              </Button>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="gap-1.5"
              disabled={embeddingBusy || saving}
              onClick={() => void handleEmbedAllBlocks()}
            >
              {embeddingBusy ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3.5" />
              )}
              {CAREER_COPY.indexExperienceAction}
              {blocksMissingEmbeddings > 0 && (
                <Badge variant="outline" className="ml-0.5 text-[10px]">
                  {blocksMissingEmbeddings}
                </Badge>
              )}
            </Button>
            <IngestProgressList items={embedProgress} />
            <ScrollArea className="min-h-0 flex-1 rounded-md border border-border/60">
              <div className="flex flex-col gap-0.5 p-1">
                {blocks.length === 0 ? (
                  <p className="px-2 py-4 text-center text-muted-foreground text-xs">
                    No experience blocks yet. Create one or import a resume.
                  </p>
                ) : (
                  blocks.map((block) => (
                    <button
                      key={block.id}
                      type="button"
                      onClick={() => setSelectedBlockId(block.id)}
                      className={cn(
                        "flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors",
                        selectedBlockId === block.id
                          ? "bg-sidebar-accent text-foreground"
                          : "hover:bg-muted/60",
                      )}
                    >
                      <span className="truncate font-medium text-sm">
                        {block.title || "Untitled"}
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {block.org || "No org"} · {block.kind}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </ScrollArea>
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              onClick={() => void handleNewPersona()}
              disabled={saving}
            >
              <PlusIcon className="size-3.5" />
              New persona
            </Button>
            <ScrollArea className="min-h-0 flex-1 rounded-md border border-border/60">
              <div className="flex flex-col gap-0.5 p-1">
                {personas.map((persona) => (
                  <button
                    key={persona.id}
                    type="button"
                    onClick={() => setSelectedPersonaId(persona.id)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors",
                      selectedPersonaId === persona.id
                        ? "bg-sidebar-accent text-foreground"
                        : "hover:bg-muted/60",
                    )}
                  >
                    <span className="truncate font-medium text-sm">
                      {persona.label}
                    </span>
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      {persona.id}
                    </Badge>
                  </button>
                ))}
              </div>
            </ScrollArea>
          </>
        )}
      </aside>

      <div className="min-w-0 flex-1 overflow-auto rounded-lg border border-border/60 bg-card/30 p-4">
        {pane === "blocks" ? (
          selectedBlock ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-medium text-sm">Edit block</h2>
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-1 text-destructive-text hover:text-destructive-text"
                  onClick={() =>
                    setPendingDeleteBlock({
                      id: selectedBlock.id,
                      title: selectedBlock.title || "Untitled",
                    })
                  }
                  disabled={saving}
                >
                  <Trash2Icon className="size-3.5" />
                  Delete
                </Button>
              </div>
              <BlockEditor
                key={selectedBlock.id}
                block={selectedBlock}
                personas={personas}
                saving={saving}
                onSave={async (next) => {
                  try {
                    await saveBlock(next);
                    toast.success("Block saved");
                  } catch {
                    toast.error("Failed to save block");
                  }
                }}
              />
            </div>
          ) : blocks.length === 0 ? (
            <FirstRunGuide
              onImport={() => setImportOpen(true)}
              onKnowledge={() => setActiveTab("knowledge")}
              onSynthesize={() => setActiveTab("synthesize")}
            />
          ) : (
            <EmptyEditor hint="Select or create an experience block." />
          )
        ) : selectedPersona ? (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-medium text-sm">Edit persona</h2>
              {!isSeededPersonaId(selectedPersona.id) && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-1 text-destructive-text hover:text-destructive-text"
                  onClick={() =>
                    setPendingDeletePersona({
                      id: selectedPersona.id,
                      label: selectedPersona.label || selectedPersona.id,
                    })
                  }
                  disabled={saving}
                >
                  <Trash2Icon className="size-3.5" />
                  Delete
                </Button>
              )}
            </div>
            <PersonaEditor
              key={selectedPersona.id}
              persona={selectedPersona}
              saving={saving}
              onSave={async (next) => {
                try {
                  await savePersona(next);
                  toast.success("Persona saved");
                } catch {
                  toast.error("Failed to save persona");
                }
              }}
            />
          </div>
        ) : (
          <EmptyEditor hint="Select or create a persona." />
        )}
      </div>

      <ResumeImportWizard open={importOpen} onOpenChange={setImportOpen} />

      <ConfirmDialog
        open={pendingDeleteBlock != null}
        onOpenChange={(next) => {
          if (!next) setPendingDeleteBlock(null);
        }}
        title="Delete Experience Block?"
        description="This permanently removes this experience block and its associated embeddings from your career database."
        targetName={pendingDeleteBlock?.title}
        confirmLabel="Delete Block"
        cancelLabel="Cancel"
        destructive
        loading={saving}
        onConfirm={() => {
          if (pendingDeleteBlock) {
            return handleDeleteBlock(pendingDeleteBlock.id);
          }
        }}
      />

      <ConfirmDialog
        open={pendingDeletePersona != null}
        onOpenChange={(next) => {
          if (!next) setPendingDeletePersona(null);
        }}
        title="Delete Persona?"
        description="This permanently removes this custom persona from your career database."
        targetName={pendingDeletePersona?.label}
        confirmLabel="Delete Persona"
        cancelLabel="Cancel"
        destructive
        loading={saving}
        onConfirm={() => {
          if (pendingDeletePersona) {
            return handleDeletePersona(pendingDeletePersona.id);
          }
        }}
      />
    </div>
  );
}

function EmptyEditor({ hint }: { hint: string }) {
  return (
    <div className="flex h-full min-h-[200px] items-center justify-center text-muted-foreground text-sm">
      {hint}
    </div>
  );
}

function FirstRunGuide({
  onImport,
  onKnowledge,
  onSynthesize,
}: {
  onImport: () => void;
  onKnowledge: () => void;
  onSynthesize: () => void;
}) {
  const kbSourceCount = useCareerStore((s) => s.kbSourceCount);
  const refreshKbCoverage = useCareerStore((s) => s.refreshKbCoverage);

  useEffect(() => {
    void refreshKbCoverage();
  }, [refreshKbCoverage]);

  const kbReady = kbSourceCount != null && kbSourceCount > 0;

  const steps = [
    {
      n: 1,
      title: "Import resume",
      detail:
        "Extract experience blocks from a LaTeX resume into your database.",
      icon: FileUpIcon,
      actionLabel: "Import resume",
      onAction: onImport,
      done: false,
    },
    {
      n: 2,
      title: "Add knowledge",
      detail: kbReady
        ? `Knowledge base ready — ${kbSourceCount} source${kbSourceCount === 1 ? "" : "s"} ingested.`
        : "Ingest papers, notes, or evidence so synthesis can ground bullets.",
      icon: BookOpenIcon,
      actionLabel: "Open Knowledge",
      onAction: onKnowledge,
      done: kbReady,
    },
    {
      n: 3,
      title: "Synthesize",
      detail: "Paste a job description and generate a tailored resume variant.",
      icon: SparklesIcon,
      actionLabel: "Open Synthesize",
      onAction: onSynthesize,
      done: false,
    },
  ];

  return (
    <div className="mx-auto flex h-full max-w-lg flex-col justify-center gap-6 py-6">
      <div className="space-y-1 text-center">
        <h2 className="font-medium text-base">Get started with Career</h2>
        <p className="text-muted-foreground text-sm">
          Three steps to tailor a resume from your experience database.
        </p>
      </div>
      <ol className="space-y-3">
        {steps.map((step) => {
          const Icon = step.icon;
          return (
            <li
              key={step.n}
              className="flex gap-3 rounded-lg border border-border/60 bg-background/60 p-3"
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full font-medium text-xs",
                  step.done
                    ? "bg-success/15 text-success-text"
                    : "bg-muted text-foreground",
                )}
              >
                {step.done ? <CheckIcon className="size-3.5" /> : step.n}
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex items-start gap-2">
                  <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium text-sm leading-snug">
                      {step.title}
                    </p>
                    <p className="text-muted-foreground text-xs leading-relaxed">
                      {step.detail}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={step.n === 1 ? "default" : "outline"}
                  className="gap-1.5"
                  onClick={step.onAction}
                >
                  <Icon className="size-3.5" />
                  {step.actionLabel}
                </Button>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
