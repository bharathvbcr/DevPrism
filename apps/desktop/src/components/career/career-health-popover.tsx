import { useCallback, useState, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  DatabaseIcon,
  DownloadIcon,
  Loader2Icon,
  RefreshCwIcon,
  SettingsIcon,
  XCircleIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { dispatchOpenSettings } from "@/lib/home-flow-events";
import { backfillBlockEmbeddings, backfillKbEmbeddings } from "@/lib/career";
import { CAREER_COPY } from "@/lib/career/copy";
import {
  FALLBACK_EMBED_MODEL,
  getOllamaBaseUrl,
  resolveOllamaCredential,
} from "@/lib/ollama";
import type {
  ReadinessLevel,
  SynthesisReadiness,
} from "@/lib/resume-synthesis/preflight";
import { useCareerStore } from "@/stores/career-store";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useOllamaPullStore } from "@/stores/ollama-pull-store";
import { useSynthesisStore } from "@/stores/synthesis-store";

type OverallHealth = "checking" | "ok" | "warn" | "error";

function computeOverallHealth(
  readiness: SynthesisReadiness | null,
): OverallHealth {
  if (!readiness) return "checking";
  if (!readiness.canRunWithAi || readiness.data.status === "error") {
    return "error";
  }
  if (readiness.embeddingsDown || readiness.data.status === "warn") {
    return "warn";
  }
  return "ok";
}

function LevelIcon({ level }: { level: ReadinessLevel }) {
  if (level === "ok") {
    return (
      <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-success-text" />
    );
  }
  if (level === "warn") {
    return (
      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning-text" />
    );
  }
  return (
    <XCircleIcon className="mt-0.5 size-3.5 shrink-0 text-destructive-text" />
  );
}

/**
 * Shared Career health status pill and popover mounted in `CareerHeader`.
 * Consolidates AI writing, semantic search, experience blocks, and knowledge
 * sources with single remediation actions.
 */
export function CareerHealthPopover() {
  const readiness = useSynthesisStore((s) => s.readiness);
  const readinessLoading = useSynthesisStore((s) => s.readinessLoading);
  const refreshReadiness = useSynthesisStore((s) => s.refreshReadiness);
  const setActiveTab = useCareerStore((s) => s.setActiveTab);
  const refreshMissingBlockEmbeddings = useCareerStore(
    (s) => s.refreshMissingBlockEmbeddings,
  );
  const pulling = useOllamaPullStore((s) => s.pulling);
  const pull = useOllamaPullStore((s) => s.pull);

  const [open, setOpen] = useState(false);
  const [indexing, setIndexing] = useState(false);

  const overall = computeOverallHealth(readiness);

  const handleInstallSearchModel = useCallback(async () => {
    try {
      const creds = useClaudeSetupStore.getState().openAiCredentials ?? [];
      const baseUrl = getOllamaBaseUrl(resolveOllamaCredential(creds, null));
      await pull(FALLBACK_EMBED_MODEL.id, baseUrl);
      toast.success(CAREER_COPY.semanticSearchInstallingToast);
      void refreshReadiness({ forceEmbedProbe: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [pull, refreshReadiness]);

  const handleIndexBlocks = useCallback(async () => {
    setIndexing(true);
    try {
      const out = await backfillBlockEmbeddings();
      if (out.deferred) {
        toast.warning(CAREER_COPY.indexDeferredToast);
      } else if (out.embedded === 0) {
        toast.success(CAREER_COPY.indexAllUpToDate);
      } else {
        toast.success(CAREER_COPY.indexUpdatedCount(out.embedded, "block"));
      }
      void refreshMissingBlockEmbeddings();
      void refreshReadiness({ forceEmbedProbe: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setIndexing(false);
    }
  }, [refreshMissingBlockEmbeddings, refreshReadiness]);

  const handleIndexKnowledge = useCallback(async () => {
    setIndexing(true);
    try {
      const out = await backfillKbEmbeddings();
      if (out.deferred) {
        toast.warning(CAREER_COPY.indexDeferredToast);
      } else if (out.embedded === 0) {
        toast.success(CAREER_COPY.indexAllUpToDate);
      } else {
        toast.success(CAREER_COPY.indexUpdatedCount(out.embedded, "note"));
      }
      void refreshReadiness({ forceEmbedProbe: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setIndexing(false);
    }
  }, [refreshReadiness]);

  const pillLabel =
    overall === "checking"
      ? CAREER_COPY.healthChecking
      : overall === "ok"
        ? CAREER_COPY.healthReady
        : overall === "warn"
          ? CAREER_COPY.healthLimited
          : CAREER_COPY.healthSetupNeeded;

  const blockCount = readiness?.data.blockCount ?? null;
  const blocksPending = readiness?.data.blocksMissingEmbeddings ?? 0;
  const blockLevel: ReadinessLevel =
    blockCount == null || blockCount === 0
      ? "error"
      : blocksPending > 0
        ? "warn"
        : "ok";
  const blockMessage =
    blockCount == null
      ? CAREER_COPY.experienceBlocksUnknown
      : blockCount === 0
        ? CAREER_COPY.experienceBlocksEmpty
        : blocksPending > 0
          ? `${CAREER_COPY.experienceBlocksCount(blockCount)} · ${CAREER_COPY.missingIndexBadge(blocksPending)}`
          : CAREER_COPY.experienceBlocksCount(blockCount);

  const kbCount = readiness?.data.kbSourceCount ?? null;
  const kbPending = readiness?.data.kbChunksMissingEmbeddings ?? 0;
  const kbLevel: ReadinessLevel =
    kbCount == null || kbCount === 0 || kbPending > 0 ? "warn" : "ok";
  const kbMessage =
    kbCount == null
      ? CAREER_COPY.knowledgeSourcesUnknown
      : kbCount === 0
        ? CAREER_COPY.knowledgeSourcesEmpty
        : kbPending > 0
          ? `${CAREER_COPY.knowledgeSourcesCount(kbCount)} · ${CAREER_COPY.missingIndexBadge(kbPending)}`
          : CAREER_COPY.knowledgeSourcesCount(kbCount);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`${CAREER_COPY.healthLabel}: ${pillLabel}`}
          className={cn(
            "h-7 gap-1.5 rounded-full px-2.5 text-xs",
            overall === "error" && "border-destructive/50",
            overall === "warn" && "border-warning/50",
          )}
        >
          {overall === "checking" || readinessLoading ? (
            <Loader2Icon className="size-3 animate-spin text-muted-foreground" />
          ) : overall === "ok" ? (
            <CheckCircle2Icon className="size-3 text-success-text" />
          ) : overall === "warn" ? (
            <AlertTriangleIcon className="size-3 text-warning-text" />
          ) : (
            <XCircleIcon className="size-3 text-destructive-text" />
          )}
          <span>{pillLabel}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3 sm:w-96">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <h2 className="font-medium text-xs">{CAREER_COPY.healthLabel}</h2>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 gap-1 px-2 text-[11px]"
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

        {!readiness ? (
          <div
            className="space-y-2"
            role="status"
            aria-label="Checking Career health"
          >
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <ul className="space-y-2">
            <HealthRow
              level={readiness.text.status}
              title={CAREER_COPY.aiWritingTitle}
              message={readiness.text.message}
              action={
                !readiness.text.available ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[11px]"
                    onClick={() => {
                      setOpen(false);
                      dispatchOpenSettings("ai");
                    }}
                  >
                    <SettingsIcon className="size-3" />
                    {CAREER_COPY.openAiSettings}
                  </Button>
                ) : null
              }
            />

            <HealthRow
              level={readiness.embeddings.status}
              title={CAREER_COPY.semanticSearchTitle}
              message={readiness.embeddings.message}
              action={
                !readiness.embeddings.available ? (
                  readiness.embeddings.issue === "no-model" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 gap-1 px-2 text-[11px]"
                      disabled={pulling}
                      onClick={() => void handleInstallSearchModel()}
                    >
                      <DownloadIcon className="size-3" />
                      {CAREER_COPY.semanticSearchInstallAction}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 gap-1 px-2 text-[11px]"
                      onClick={() => {
                        setOpen(false);
                        dispatchOpenSettings("ai");
                      }}
                    >
                      <SettingsIcon className="size-3" />
                      {CAREER_COPY.openAiSettings}
                    </Button>
                  )
                ) : null
              }
            />

            <HealthRow
              level={blockLevel}
              title={CAREER_COPY.experienceBlocksTitle}
              message={blockMessage}
              action={
                blockCount === 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[11px]"
                    onClick={() => {
                      setOpen(false);
                      setActiveTab("database");
                    }}
                  >
                    <DatabaseIcon className="size-3" />
                    {CAREER_COPY.openDatabase}
                  </Button>
                ) : blocksPending > 0 && readiness.embeddings.available ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[11px]"
                    disabled={indexing}
                    onClick={() => void handleIndexBlocks()}
                  >
                    {indexing ? (
                      <Loader2Icon className="size-3 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3" />
                    )}
                    {CAREER_COPY.indexPendingAction(blocksPending)}
                  </Button>
                ) : null
              }
            />

            <HealthRow
              level={kbLevel}
              title={CAREER_COPY.knowledgeSourcesTitle}
              message={kbMessage}
              action={
                kbCount === 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[11px]"
                    onClick={() => {
                      setOpen(false);
                      setActiveTab("knowledge");
                    }}
                  >
                    <BookOpenIcon className="size-3" />
                    {CAREER_COPY.openKnowledge}
                  </Button>
                ) : kbPending > 0 && readiness.embeddings.available ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[11px]"
                    disabled={indexing}
                    onClick={() => void handleIndexKnowledge()}
                  >
                    {indexing ? (
                      <Loader2Icon className="size-3 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3" />
                    )}
                    {CAREER_COPY.indexPendingAction(kbPending)}
                  </Button>
                ) : null
              }
            />
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

function HealthRow({
  level,
  title,
  message,
  action,
}: {
  level: ReadinessLevel;
  title: string;
  message: string;
  action?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-1.5 rounded-md border border-border/50 bg-muted/20 px-2.5 py-2">
      <div className="flex items-start gap-2">
        <LevelIcon level={level} />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-xs leading-snug">{title}</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground leading-relaxed">
            {message}
          </p>
        </div>
      </div>
      {action ? (
        <div className="ml-5 flex flex-wrap gap-1.5">{action}</div>
      ) : null}
    </li>
  );
}
