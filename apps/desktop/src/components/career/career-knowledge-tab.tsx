import { useCallback, useEffect, useId, useState } from "react";
import {
  BookMarkedIcon,
  BookOpenIcon,
  EyeIcon,
  FileUpIcon,
  Loader2Icon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { InlineBanner } from "@/components/ui/inline-banner";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  backfillKbEmbeddings,
  deleteKbSource,
  ingestFilePath,
  ingestMarkdownText,
  ingestMindmapText,
  listKbChunks,
  listKbSources,
  seedPublicationsFromBibtex,
  type KbSourceRow,
  type ProcessingProgress,
} from "@/lib/career";
import { debounce, onCareerDbChanged } from "@/lib/career/db-events";
import { useCareerStore } from "@/stores/career-store";
import { pickProjectFiles } from "@/lib/platform-dialog";
import {
  FALLBACK_EMBED_MODEL,
  getOllamaBaseUrl,
  resolveOllamaCredential,
} from "@/lib/ollama";
import { dispatchOpenSettings } from "@/lib/home-flow-events";
import { useOllamaPullStore } from "@/stores/ollama-pull-store";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { IngestProgressList, type IngestProgressItem } from "./ingest-progress";
import { PublicationImportWizard } from "./publication-import-wizard";
import { KbSourceViewerDialog } from "./kb-source-viewer-dialog";
import { scratchSuffix, uniqueId } from "@/lib/unique-id";

function fileLabel(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function CareerKnowledgeTab() {
  const [sources, setSources] = useState<KbSourceRow[]>([]);
  /** null = the chunks lookup failed — embed coverage unknown, not clean. */
  const [missingBySource, setMissingBySource] = useState<Map<
    string,
    number
  > | null>(new Map());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteKind, setPasteKind] = useState<"markdown" | "mindmap" | "bibtex">(
    "markdown",
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [progressItems, setProgressItems] = useState<IngestProgressItem[]>([]);
  const [pubImportOpen, setPubImportOpen] = useState(false);
  const [viewingSource, setViewingSource] = useState<KbSourceRow | null>(null);
  const [pendingDeleteSource, setPendingDeleteSource] =
    useState<KbSourceRow | null>(null);
  const pulling = useOllamaPullStore((s) => s.pulling);
  const pull = useOllamaPullStore((s) => s.pull);

  const refresh = useCallback(async () => {
    setLoading(true);
    // Keep the shared coverage count (first-run guide) in sync with
    // mutations made here.
    void useCareerStore.getState().refreshKbCoverage();
    try {
      const [nextSources, missingChunks] = await Promise.all([
        listKbSources(),
        listKbChunks(undefined, true).catch(() => null),
      ]);
      if (missingChunks == null) {
        setMissingBySource(null);
      } else {
        const counts = new Map<string, number>();
        for (const chunk of missingChunks) {
          counts.set(chunk.sourceId, (counts.get(chunk.sourceId) ?? 0) + 1);
        }
        setMissingBySource(counts);
      }
      setSources(nextSources);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  const pasteContentId = useId();

  // External career.db commits (e.g. MCP ingest while this tab is open).
  useEffect(() => {
    return onCareerDbChanged(debounce(() => void refresh(), 400));
  }, [refresh]);

  const patchItem = (
    id: string,
    patch:
      | Partial<IngestProgressItem>
      | ((prev: IngestProgressItem) => IngestProgressItem),
  ) => {
    setProgressItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        return typeof patch === "function"
          ? patch(item)
          : { ...item, ...patch };
      }),
    );
  };

  const handleIngestFiles = async () => {
    const paths = await pickProjectFiles({
      title: "Ingest knowledge sources",
      multiple: true,
      filters: [
        {
          name: "Knowledge",
          extensions: ["md", "markdown", "txt", "pdf", "opml", "mm", "bib"],
        },
      ],
    });
    if (!paths?.length) return;
    setBusy(true);
    setNotice(null);
    const items: IngestProgressItem[] = paths.map((path) => ({
      id: path,
      label: fileLabel(path),
      status: "pending",
    }));
    setProgressItems(items);
    try {
      let deferred = false;
      for (const path of paths) {
        patchItem(path, { status: "active" });
        const onProgress = (progress: ProcessingProgress) => {
          patchItem(path, { progress, status: "active" });
        };
        try {
          const lower = path.toLowerCase();
          if (lower.endsWith(".bib")) {
            const { readTexFileContent } = await import("@/lib/tauri/fs");
            const bib = await readTexFileContent(path);
            const seeded = await seedPublicationsFromBibtex(bib, {
              uri: path,
              title: fileLabel(path),
              onProgress,
            });
            if (seeded.embed.deferred) {
              deferred = true;
              patchItem(path, {
                status: "deferred",
                error: seeded.embed.error,
                progress: {
                  phase: "done",
                  current: 1,
                  total: 1,
                  itemLabel: fileLabel(path),
                  chunks: seeded.report.chunkCount,
                  detail: "Stored; embeddings deferred",
                },
              });
            } else {
              patchItem(path, {
                status: "done",
                progress: {
                  phase: "done",
                  current: 1,
                  total: 1,
                  itemLabel: fileLabel(path),
                  chunks: seeded.report.chunkCount,
                  detail: `Embedded ${seeded.embed.embedded}`,
                },
              });
            }
          } else {
            const out = await ingestFilePath(path, undefined, { onProgress });
            if (out.embed.deferred) {
              deferred = true;
              patchItem(path, {
                status: "deferred",
                error: out.embed.error,
              });
            } else {
              patchItem(path, { status: "done" });
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          patchItem(path, { status: "error", error: message });
          throw err;
        }
      }
      if (deferred) {
        setNotice(
          "Notes saved, but search indexing is paused. Install a search model or configure a provider in AI settings, then index notes.",
        );
        toast.warning(
          `Saved ${paths.length} source(s), but search indexing was paused`,
        );
      } else {
        toast.success(`Ingested ${paths.length} source(s)`);
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePasteIngest = async () => {
    const text = pasteText.trim();
    if (!text) return;
    setBusy(true);
    setNotice(null);
    const id = uniqueId("paste");
    setProgressItems([
      {
        id,
        label: `Pasted ${pasteKind}`,
        status: "active",
      },
    ]);
    const onProgress = (progress: ProcessingProgress) => {
      patchItem(id, { progress, status: "active" });
    };
    try {
      let deferred = false;
      if (pasteKind === "bibtex") {
        const seeded = await seedPublicationsFromBibtex(text, {
          uri: `paste://bibtex-${scratchSuffix()}`,
          title: "Pasted bibliography",
          onProgress,
        });
        deferred = seeded.embed.deferred;
      } else if (pasteKind === "mindmap") {
        const out = await ingestMindmapText(text, {
          uri: `paste://mindmap-${scratchSuffix()}`,
          title: "Pasted mind map",
          sourceType: "mindmap",
          onProgress,
        });
        deferred = out.embed.deferred;
      } else {
        const out = await ingestMarkdownText(text, {
          uri: `paste://markdown-${scratchSuffix()}`,
          title: "Pasted markdown",
          sourceType: "markdown",
          onProgress,
        });
        deferred = out.embed.deferred;
      }
      patchItem(id, {
        status: deferred ? "deferred" : "done",
      });
      if (deferred) {
        setNotice(
          "Notes saved, but search indexing is paused. Install a search model, then index notes.",
        );
        toast.warning("Saved content, but search indexing was paused");
      } else {
        toast.success("Ingested pasted content");
      }
      setPasteText("");
      await refresh();
    } catch (err) {
      patchItem(id, {
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    try {
      await deleteKbSource(id);
      setPendingDeleteSource(null);
      toast.success("Source removed");
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBackfill = async () => {
    setBusy(true);
    const id = "backfill";
    setProgressItems([
      { id, label: "Index knowledge notes", status: "active" },
    ]);
    try {
      const out = await backfillKbEmbeddings({
        onProcessingProgress: (progress) => {
          patchItem(id, { progress, status: "active" });
        },
      });
      if (out.deferred) {
        if (out.error) {
          console.warn("Knowledge indexing deferred:", out.error);
        }
        patchItem(id, { status: "deferred" });
        setNotice(
          "Semantic search is still unavailable. Install a search model or configure a provider in AI settings.",
        );
        toast.warning(
          "Semantic search is still unavailable. Install a search model or open AI settings.",
        );
      } else {
        patchItem(id, {
          status: "done",
          progress: {
            phase: "done",
            current: out.embedded,
            total: Math.max(1, out.embedded),
            chunks: out.embedded,
            detail: `Indexed ${out.embedded} section(s)`,
          },
        });
        setNotice(null);
        toast.success(`Indexed ${out.embedded} section(s)`);
      }
      await refresh();
    } catch (err) {
      patchItem(id, {
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePullEmbed = async () => {
    try {
      const creds = useClaudeSetupStore.getState().openAiCredentials ?? [];
      const baseUrl = getOllamaBaseUrl(resolveOllamaCredential(creds, null));
      await pull(FALLBACK_EMBED_MODEL.id, baseUrl);
      toast.success("Installing search model…");
    } catch (err) {
      console.warn("Search model install failed:", err);
      toast.error(
        "Could not install search model. Open AI settings to configure one.",
      );
    }
  };

  return (
    <div className="flex h-full min-h-0 gap-4">
      <KbSourceViewerDialog
        source={viewingSource}
        open={viewingSource != null}
        onOpenChange={(next) => {
          if (!next) setViewingSource(null);
        }}
      />
      <ConfirmDialog
        open={pendingDeleteSource != null}
        onOpenChange={(next) => {
          if (!next) setPendingDeleteSource(null);
        }}
        title="Delete Knowledge Source?"
        description={
          pendingDeleteSource
            ? `This permanently removes this knowledge source and its ${pendingDeleteSource.chunkCount} ${pendingDeleteSource.chunkCount === 1 ? "chunk and associated embedding" : "chunks and associated embeddings"}.`
            : ""
        }
        targetName={
          pendingDeleteSource
            ? pendingDeleteSource.title ||
              pendingDeleteSource.uri ||
              pendingDeleteSource.id
            : undefined
        }
        confirmLabel="Delete Source"
        cancelLabel="Cancel"
        destructive
        loading={busy}
        onConfirm={() => {
          if (pendingDeleteSource) {
            return handleDelete(pendingDeleteSource.id);
          }
        }}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            className="gap-1.5"
            disabled={busy}
            onClick={() => void handleIngestFiles()}
          >
            {busy ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <FileUpIcon className="size-3.5" />
            )}
            Ingest files
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="gap-1.5"
            disabled={busy}
            onClick={() => setPubImportOpen(true)}
          >
            <BookMarkedIcon className="size-3.5" />
            Import publications from BibTeX
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="gap-1.5"
            disabled={busy}
            onClick={() => void handleBackfill()}
          >
            <RefreshCwIcon className="size-3.5" />
            Index notes
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={pulling || busy}
            onClick={() => void handlePullEmbed()}
          >
            Install search model
          </Button>
        </div>

        <PublicationImportWizard
          open={pubImportOpen}
          onOpenChange={setPubImportOpen}
        />

        {notice && (
          <InlineBanner
            kind="warning"
            title="Search indexing paused"
            message={notice}
            actionLabel="Install search model"
            onAction={() => void handlePullEmbed()}
            secondaryActionLabel="AI settings"
            onSecondaryAction={() => dispatchOpenSettings("ai")}
            onDismiss={() => setNotice(null)}
          />
        )}

        <IngestProgressList items={progressItems} title="Processing" />

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={pasteContentId}>Paste content</Label>
            <div className="flex gap-1">
              {(
                [
                  ["markdown", "Markdown"],
                  ["mindmap", "OPML / mind map"],
                  ["bibtex", "BibTeX"],
                ] as const
              ).map(([id, label]) => (
                <Button
                  key={id}
                  type="button"
                  size="sm"
                  variant={pasteKind === id ? "secondary" : "ghost"}
                  className="h-7 text-[11px]"
                  onClick={() => setPasteKind(id)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
          <Textarea
            id={pasteContentId}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={
              pasteKind === "bibtex"
                ? "@article{…}"
                : pasteKind === "mindmap"
                  ? "<opml>…</opml> or FreeMind XML"
                  : "# Notes\n\nPaste wiki / Obsidian markdown…"
            }
            className="min-h-[140px] font-mono text-xs"
            disabled={busy}
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !pasteText.trim()}
            onClick={() => void handlePasteIngest()}
          >
            Ingest paste
          </Button>
        </div>
      </div>

      <aside className="flex w-[min(100%,340px)] shrink-0 flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="font-medium text-sm">Sources</h2>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
        {missingBySource == null && sources.length > 0 && !loading && (
          <p className="text-[11px] text-warning">
            Couldn't verify embed coverage — refresh to retry.
          </p>
        )}
        {loading && sources.length === 0 ? (
          <p className="text-muted-foreground text-xs">Loading…</p>
        ) : sources.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border/60 border-dashed bg-muted/20 px-4 py-8 text-center">
            <BookOpenIcon className="size-6 text-muted-foreground" />
            <p className="text-muted-foreground text-xs leading-relaxed">
              No sources yet. Ingest markdown, PDFs, mind maps, or BibTeX to
              ground synthesis rewrites.
            </p>
          </div>
        ) : (
          <ScrollArea className="min-h-0 flex-1 rounded-lg border border-border/60">
            <ul className="space-y-1 p-2">
              {sources.map((s) => {
                const missing = missingBySource?.get(s.id) ?? 0;
                return (
                  <li
                    key={s.id}
                    className="flex items-start gap-2 rounded-md border border-border/40 px-2 py-1.5"
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      onClick={() => setViewingSource(s)}
                      aria-label={`View ${s.title || s.uri || s.id}`}
                    >
                      <p className="truncate font-medium text-xs underline-offset-2 hover:underline group-hover:underline">
                        {s.title || s.uri || s.id}
                      </p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        <Badge variant="outline" className="text-[10px]">
                          {s.sourceType}
                        </Badge>
                        <Badge variant="secondary" className="text-[10px]">
                          {s.chunkCount} chunks
                        </Badge>
                        {missingBySource != null && missing > 0 && (
                          <Badge
                            variant="destructive"
                            className="text-[10px]"
                            title="Chunks without embeddings"
                          >
                            {missing} missing embeds
                          </Badge>
                        )}
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7 shrink-0 text-muted-foreground"
                        disabled={busy}
                        onClick={() => setViewingSource(s)}
                        aria-label={`View contents of ${s.title || s.uri || s.id}`}
                      >
                        <EyeIcon className="size-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7 shrink-0 text-muted-foreground"
                        disabled={busy}
                        onClick={() => setPendingDeleteSource(s)}
                        aria-label="Delete source"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </ScrollArea>
        )}
      </aside>
    </div>
  );
}
