import { useCallback, useState } from "react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  DatabaseIcon,
  DownloadIcon,
  FileUpIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
  SettingsIcon,
  XCircleIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { dispatchOpenSettings } from "@/lib/home-flow-events";
import { backfillBlockEmbeddings, backfillKbEmbeddings } from "@/lib/career";
import {
  FALLBACK_EMBED_MODEL,
  getOllamaBaseUrl,
  resolveOllamaCredential,
} from "@/lib/ollama";
import {
  pendingEmbedCount,
  type ReadinessLevel,
  type SynthesisReadiness,
} from "@/lib/resume-synthesis/preflight";
import { useCareerStore } from "@/stores/career-store";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useOllamaPullStore } from "@/stores/ollama-pull-store";
import { useSynthesisStore } from "@/stores/synthesis-store";

interface ReadinessIssue {
  id: string;
  level: Exclude<ReadinessLevel, "ok">;
  title: string;
  message: string;
  technicalDetail?: string;
  actionLabel?: string;
  actionIcon?:
    | "settings"
    | "import"
    | "database"
    | "download"
    | "knowledge"
    | "index";
  actionBusy?: boolean;
  onAction?: () => void;
}

function LevelIcon({ level }: { level: ReadinessLevel }) {
  if (level === "ok") {
    return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />;
  }
  if (level === "warn") {
    return <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />;
  }
  return <XCircleIcon className="size-3.5 shrink-0 text-destructive" />;
}

function ActionIcon({
  icon,
  busy,
}: {
  icon?: ReadinessIssue["actionIcon"];
  busy?: boolean;
}) {
  if (busy) {
    return <Loader2Icon className="size-3 animate-spin" />;
  }
  switch (icon) {
    case "settings":
      return <SettingsIcon className="size-3" />;
    case "import":
      return <FileUpIcon className="size-3" />;
    case "database":
      return <DatabaseIcon className="size-3" />;
    case "download":
      return <DownloadIcon className="size-3" />;
    case "knowledge":
      return <PlusIcon className="size-3" />;
    case "index":
      return <RefreshCwIcon className="size-3" />;
    default:
      return null;
  }
}

export interface ReadinessStripProps {
  className?: string;
  blockCount: number;
  onAddKnowledge: () => void;
  onImportResume: () => void;
  onOpenDatabase: () => void;
}

/**
 * Unified readiness strip for Career → Synthesize.
 * Renders a compact single-line summary when ready, and expands only
 * failing or degraded checks with one remediation action per issue.
 */
export function ReadinessStrip({
  className,
  blockCount,
  onAddKnowledge,
  onImportResume,
  onOpenDatabase,
}: ReadinessStripProps) {
  const readiness = useSynthesisStore((s) => s.readiness);
  const readinessLoading = useSynthesisStore((s) => s.readinessLoading);
  const refreshReadiness = useSynthesisStore((s) => s.refreshReadiness);
  const setActiveTab = useCareerStore((s) => s.setActiveTab);
  const refreshMissingBlockEmbeddings = useCareerStore(
    (s) => s.refreshMissingBlockEmbeddings,
  );
  const pulling = useOllamaPullStore((s) => s.pulling);
  const pull = useOllamaPullStore((s) => s.pull);
  const [indexing, setIndexing] = useState(false);

  const handleInstallSearchModel = useCallback(async () => {
    try {
      const creds = useClaudeSetupStore.getState().openAiCredentials ?? [];
      const baseUrl = getOllamaBaseUrl(resolveOllamaCredential(creds, null));
      await pull(FALLBACK_EMBED_MODEL.id, baseUrl);
      toast.success("Installing search model…");
      void refreshReadiness({ forceEmbedProbe: true });
    } catch (err) {
      console.warn("Search model install failed:", err);
      toast.error(
        "Could not install search model. Open AI settings to configure one.",
      );
    }
  }, [pull, refreshReadiness]);

  const handleIndexPending = useCallback(async () => {
    setIndexing(true);
    try {
      const [blocksOut, kbOut] = await Promise.all([
        backfillBlockEmbeddings(),
        backfillKbEmbeddings(),
      ]);
      const deferred = blocksOut.deferred || kbOut.deferred;
      const indexed = blocksOut.embedded + kbOut.embedded;
      if (deferred) {
        if (blocksOut.error || kbOut.error) {
          console.warn(
            "Search indexing deferred:",
            blocksOut.error ?? kbOut.error,
          );
        }
        toast.warning(
          "Semantic search is still unavailable. Install a search model or open AI settings.",
        );
      } else if (indexed === 0) {
        toast.success("Everything is already indexed");
      } else {
        toast.success(`Indexed ${indexed} item${indexed === 1 ? "" : "s"}`);
      }
      void refreshMissingBlockEmbeddings();
      void refreshReadiness({ forceEmbedProbe: true });
    } catch (err) {
      console.warn("Search indexing failed:", err);
      toast.error("Could not update the search index.");
    } finally {
      setIndexing(false);
    }
  }, [refreshMissingBlockEmbeddings, refreshReadiness]);

  const r: SynthesisReadiness | null = readiness;
  const showSkeleton = !r;

  if (showSkeleton) {
    return (
      <section
        className={cn(
          "flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-2",
          className,
        )}
        aria-label="Readiness"
        aria-busy="true"
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-2"
          role="status"
          aria-label="Checking readiness"
        >
          <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          <span className="text-muted-foreground text-xs">
            Checking readiness…
          </span>
          <Skeleton className="h-3.5 w-32" />
        </div>
      </section>
    );
  }

  const issues: ReadinessIssue[] = [];

  // 1. AI writer
  if (!r.text.available) {
    issues.push({
      id: "ai-writer",
      level: "error",
      title: "AI writer",
      message: r.text.message,
      actionLabel: "Open AI settings",
      actionIcon: "settings",
      onAction: () => dispatchOpenSettings("ai"),
    });
  } else if (r.text.status === "warn") {
    issues.push({
      id: "ai-writer",
      level: "warn",
      title: "AI writer",
      message: r.text.message,
      actionLabel: "Open AI settings",
      actionIcon: "settings",
      onAction: () => dispatchOpenSettings("ai"),
    });
  }

  // 2. Experience blocks
  if (r.data.blockCount == null) {
    issues.push({
      id: "blocks",
      level: "error",
      title: "Experience blocks",
      message: "Could not load experience blocks from your career database.",
      actionLabel: "Open Database",
      actionIcon: "database",
      onAction: onOpenDatabase,
    });
  } else if (blockCount === 0) {
    issues.push({
      id: "blocks",
      level: "error",
      title: "Experience blocks",
      message:
        "Add experience blocks before tailoring a resume. Import an existing resume or add entries in Database.",
      actionLabel: "Import resume",
      actionIcon: "import",
      onAction: onImportResume,
    });
  }

  // 3. Semantic search
  if (!r.embeddings.available) {
    const canInstallModel = r.embeddings.issue === "no-model";
    issues.push({
      id: "semantic-search",
      level: "warn",
      title: "Semantic search",
      message: r.embeddings.message,
      technicalDetail: r.embeddings.technicalDetail,
      actionLabel: canInstallModel
        ? "Install search model"
        : "Open AI settings",
      actionIcon: canInstallModel ? "download" : "settings",
      actionBusy: canInstallModel ? pulling : false,
      onAction: canInstallModel
        ? () => void handleInstallSearchModel()
        : () => dispatchOpenSettings("ai"),
    });
  }

  // 4. Knowledge notes
  const kbSourceCount = r.data.kbSourceCount;
  if (kbSourceCount == null) {
    issues.push({
      id: "knowledge",
      level: "warn",
      title: "Knowledge notes",
      message: "Couldn't load knowledge note count from your career database.",
      actionLabel: "Open Knowledge",
      actionIcon: "database",
      onAction: () => setActiveTab("knowledge"),
    });
  } else if (kbSourceCount === 0) {
    issues.push({
      id: "knowledge",
      level: "warn",
      title: "Knowledge notes",
      message:
        "Add notes, papers, or project write-ups to ground rewritten bullets in real evidence.",
      actionLabel: "Add knowledge",
      actionIcon: "knowledge",
      onAction: onAddKnowledge,
    });
  }

  // 5. Pending search index items (only actionable when semantic search is available)
  const pending = pendingEmbedCount(r);
  if (pending > 0 && r.embeddings.available) {
    issues.push({
      id: "pending-index",
      level: "warn",
      title: "Search index",
      message: `${pending} item${pending === 1 ? "" : "s"} waiting to be indexed for semantic search.`,
      actionLabel: `Index ${pending} pending`,
      actionIcon: "index",
      actionBusy: indexing,
      onAction: () => void handleIndexPending(),
    });
  }

  const hasError = issues.some((i) => i.level === "error");
  const hasWarn = issues.some((i) => i.level === "warn");
  const overallLevel: ReadinessLevel = hasError
    ? "error"
    : hasWarn
      ? "warn"
      : "ok";

  const showHeaderAddKnowledge = kbSourceCount != null && kbSourceCount > 0;

  const healthySummary = `${blockCount} experience block${blockCount === 1 ? "" : "s"} · ${kbSourceCount} knowledge note${kbSourceCount === 1 ? "" : "s"} · AI & semantic search ready`;

  const issueSummary = hasError
    ? `${issues.filter((i) => i.level === "error").length} item${issues.filter((i) => i.level === "error").length === 1 ? "" : "s"} needed before running`
    : `${issues.length} optional notice${issues.length === 1 ? "" : "s"} — ready to run`;

  return (
    <section
      className={cn(
        "rounded-lg border px-3 py-2",
        overallLevel === "error"
          ? "border-destructive/30 bg-destructive/5"
          : overallLevel === "warn"
            ? "border-warning/30 bg-warning/5"
            : "border-border/60 bg-muted/20",
        className,
      )}
      aria-label="Readiness"
      aria-busy={readinessLoading}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <LevelIcon level={overallLevel} />
          <Badge
            variant={
              overallLevel === "error"
                ? "destructive"
                : overallLevel === "warn"
                  ? "outline"
                  : "secondary"
            }
            className="shrink-0 text-[10px]"
          >
            {overallLevel === "error"
              ? "Setup needed"
              : overallLevel === "warn"
                ? "Notice"
                : "Ready"}
          </Badge>
          <p className="min-w-0 truncate text-muted-foreground text-xs">
            {issues.length === 0 ? healthySummary : issueSummary}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {showHeaderAddKnowledge && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={onAddKnowledge}
            >
              <BookOpenIcon className="size-3" />
              Add knowledge
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 text-[11px]"
            disabled={readinessLoading}
            onClick={() => void refreshReadiness({ forceEmbedProbe: true })}
          >
            {readinessLoading ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : (
              <RefreshCwIcon className="size-3" />
            )}
            Refresh
          </Button>
        </div>
      </div>

      {issues.length > 0 && (
        <ul className="mt-2 space-y-1.5 border-border/40 border-t pt-2">
          {issues.map((issue) => (
            <li
              key={issue.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/40 bg-background/70 px-2.5 py-2"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <LevelIcon level={issue.level} />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-xs leading-snug">
                    {issue.title}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground leading-relaxed">
                    {issue.message}
                  </p>
                  {issue.technicalDetail && (
                    <details className="mt-1 text-[11px] text-muted-foreground">
                      <summary className="cursor-pointer select-none hover:text-foreground">
                        Technical details
                      </summary>
                      <p className="mt-1 break-all font-mono text-[10px]">
                        {issue.technicalDetail}
                      </p>
                    </details>
                  )}
                </div>
              </div>
              {issue.actionLabel && issue.onAction && (
                <Button
                  type="button"
                  size="sm"
                  variant={issue.level === "error" ? "default" : "outline"}
                  className="h-7 shrink-0 gap-1 text-[11px]"
                  disabled={issue.actionBusy}
                  onClick={issue.onAction}
                >
                  <ActionIcon icon={issue.actionIcon} busy={issue.actionBusy} />
                  {issue.actionLabel}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
