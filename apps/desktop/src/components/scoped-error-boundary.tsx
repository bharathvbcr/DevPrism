import type { ErrorInfo, ReactNode } from "react";
import { ErrorBoundary, type FallbackProps } from "react-error-boundary";
import { AlertCircleIcon, RefreshCwIcon } from "lucide-react";

import { ErrorTechnicalDetails } from "@/components/error-technical-details";
import { Button } from "@/components/ui/button";
import { createLogger } from "@/lib/debug/logger";
import { cn } from "@/lib/utils";

const log = createLogger("error-boundary");

export interface ScopedErrorBoundaryAction {
  label: string;
  onClick: (resetErrorBoundary: () => void) => void;
}

export interface ScopedErrorBoundaryProps {
  scope: string;
  variant?: "pane" | "route";
  title: string;
  description: string;
  retryLabel?: string;
  secondaryAction?: ScopedErrorBoundaryAction;
  resetKeys?: unknown[];
  onReset?: () => void;
  onError?: (error: unknown, info: ErrorInfo) => void;
  className?: string;
  children: ReactNode;
}

export function ScopedErrorBoundary({
  scope,
  variant = "pane",
  title,
  description,
  retryLabel = "Try again",
  secondaryAction,
  resetKeys,
  onReset,
  onError,
  className,
  children,
}: ScopedErrorBoundaryProps) {
  const isRoute = variant === "route";

  const handleError = (error: unknown, info: ErrorInfo) => {
    log.error(`Render error in ${scope}`, {
      scope,
      variant,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      componentStack: info.componentStack ?? undefined,
    });
    onError?.(error, info);
  };

  const renderFallback = ({ error, resetErrorBoundary }: FallbackProps) => (
    <div
      role="alert"
      data-testid={`scoped-error-fallback-${scope}`}
      className={cn(
        "flex h-full min-h-0 w-full items-center justify-center overflow-auto bg-background p-6",
        !isRoute && "bg-muted/20 p-4",
        className,
      )}
    >
      <div
        className={cn(
          "flex w-full flex-col items-start gap-4 rounded-lg border border-border bg-card p-5 text-card-foreground shadow-sm",
          isRoute ? "max-w-lg p-6" : "max-w-md",
        )}
      >
        <div className="flex items-start gap-3">
          <AlertCircleIcon
            className={cn(
              "mt-0.5 shrink-0 text-destructive-text",
              isRoute ? "size-6" : "size-5",
            )}
          />
          <div className="space-y-1">
            <h2
              className={cn(
                "font-semibold text-foreground",
                isRoute ? "text-lg" : "text-sm",
              )}
            >
              {title}
            </h2>
            <p className="text-muted-foreground text-xs leading-relaxed">
              {description}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size={isRoute ? "default" : "sm"}
            onClick={resetErrorBoundary}
          >
            <RefreshCwIcon className="size-3.5" />
            {retryLabel}
          </Button>

          {secondaryAction && (
            <Button
              type="button"
              variant="outline"
              size={isRoute ? "default" : "sm"}
              onClick={() => secondaryAction.onClick(resetErrorBoundary)}
            >
              {secondaryAction.label}
            </Button>
          )}
        </div>

        <ErrorTechnicalDetails
          error={error}
          scope={scope}
          compact={!isRoute}
          className="border-border/60 border-t pt-3"
        />
      </div>
    </div>
  );

  return (
    <ErrorBoundary
      fallbackRender={renderFallback}
      resetKeys={resetKeys}
      onReset={onReset}
      onError={handleError}
    >
      {children}
    </ErrorBoundary>
  );
}
