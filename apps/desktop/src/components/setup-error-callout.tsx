import { useId, useState } from "react";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  RefreshCwIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { redactSetupSecrets, type SetupError } from "@/lib/setup-error";
import { cn } from "@/lib/utils";

export interface SetupErrorCalloutProps {
  error: SetupError | string;
  onRetry?: () => void;
  retryLabel?: string;
  onInstall?: () => void;
  installLabel?: string;
  onDismiss?: () => void;
  className?: string;
}

export function SetupErrorCallout({
  error,
  onRetry,
  retryLabel = "Retry",
  onInstall,
  installLabel = "Install",
  onDismiss,
  className,
}: SetupErrorCalloutProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const detailsId = useId();

  const summary = typeof error === "string" ? error : error.summary;
  const rawTechnicalDetail =
    typeof error === "string" ? "" : error.technicalDetail;
  const technicalDetail = rawTechnicalDetail
    ? redactSetupSecrets(rawTechnicalDetail)
    : "";

  const handleCopyDetails = async () => {
    if (!technicalDetail) return;
    const sanitized = redactSetupSecrets(technicalDetail);
    try {
      await navigator.clipboard?.writeText(sanitized);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  return (
    <div
      className={cn(
        "space-y-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3",
        className,
      )}
    >
      <p className="text-foreground text-xs leading-relaxed">{summary}</p>
      <div className="flex flex-wrap items-center gap-2">
        {onRetry && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 bg-background px-2.5 text-xs"
            onClick={onRetry}
          >
            <RefreshCwIcon className="size-3.5 text-muted-foreground" />
            <span>{retryLabel}</span>
          </Button>
        )}
        {onInstall && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 bg-background px-2.5 text-xs"
            onClick={onInstall}
          >
            <DownloadIcon className="size-3.5 text-muted-foreground" />
            <span>{installLabel}</span>
          </Button>
        )}
        {onDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-muted-foreground text-xs"
            onClick={onDismiss}
          >
            Dismiss
          </Button>
        )}
        {technicalDetail && (
          <div className="ml-0.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={detailsOpen}
              aria-controls={detailsId}
              onClick={() => setDetailsOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 text-muted-foreground text-xs transition-colors hover:text-foreground"
            >
              <ChevronRightIcon
                className={cn(
                  "size-3.5 transition-transform duration-150",
                  detailsOpen && "rotate-90",
                )}
              />
              <span>Technical details</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyDetails()}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground text-xs transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {copied ? (
                <CheckIcon className="size-3 text-success-text" />
              ) : (
                <CopyIcon className="size-3" />
              )}
              <span>{copied ? "Copied" : "Copy details"}</span>
            </button>
          </div>
        )}
      </div>
      {detailsOpen && technicalDetail && (
        <div id={detailsId} className="border-destructive/20 border-t pt-2">
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">
            {technicalDetail}
          </pre>
        </div>
      )}
    </div>
  );
}
