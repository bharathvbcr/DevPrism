import { useEffect, useRef, useState } from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function formatErrorDetails(error: unknown, scope?: string): string {
  const header = scope ? `Scope: ${scope}\n` : "";
  if (error instanceof Error) {
    const stack = error.stack ? `\n\n${error.stack}` : "";
    return `${header}${error.message}${stack}`;
  }
  return `${header}${String(error)}`;
}

interface ErrorTechnicalDetailsProps {
  error: unknown;
  scope?: string;
  compact?: boolean;
  className?: string;
}

export function ErrorTechnicalDetails({
  error,
  scope,
  compact = false,
  className,
}: ErrorTechnicalDetailsProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const detailsText = formatErrorDetails(error, scope);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(detailsText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Clipboard access may be unavailable in restricted environments.
    }
  };

  return (
    <div className={cn("w-full space-y-2", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size={compact ? "xs" : "sm"}
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="text-muted-foreground hover:text-foreground"
        >
          {expanded ? (
            <ChevronUpIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
          Technical details
        </Button>

        <Button
          type="button"
          variant="outline"
          size={compact ? "xs" : "sm"}
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <CheckIcon className="size-3.5 text-primary" />
          ) : (
            <CopyIcon className="size-3.5" />
          )}
          {copied ? "Copied" : "Copy details"}
        </Button>
      </div>

      {expanded && (
        <pre
          data-testid="error-technical-details"
          className="max-h-48 w-full overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted p-3 text-left font-mono text-foreground text-xs"
        >
          {detailsText}
        </pre>
      )}
    </div>
  );
}
