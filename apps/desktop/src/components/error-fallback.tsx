import type { FallbackProps } from "react-error-boundary";
import { AlertCircleIcon, RefreshCwIcon } from "lucide-react";

import { ErrorTechnicalDetails } from "@/components/error-technical-details";
import { Button } from "@/components/ui/button";

export function ErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  return (
    <div
      role="alert"
      className="flex h-screen w-screen items-center justify-center bg-background p-8"
    >
      <div className="w-full max-w-xl space-y-5 rounded-lg border border-border bg-card p-6 text-card-foreground shadow-sm">
        <div className="flex items-start gap-3">
          <AlertCircleIcon className="mt-0.5 size-6 shrink-0 text-destructive-text" />
          <div className="space-y-1">
            <h1 className="font-semibold text-foreground text-xl">
              Something went wrong
            </h1>
            <p className="text-muted-foreground text-sm">
              DevPrism hit an unexpected problem. Your saved files are safe. You
              can try recovering or reload the app.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={resetErrorBoundary}>
            <RefreshCwIcon className="size-4" />
            Try again
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => window.location.reload()}
          >
            Reload
          </Button>
        </div>

        <ErrorTechnicalDetails
          error={error}
          scope="app-root"
          className="border-border/60 border-t pt-3"
        />
      </div>
    </div>
  );
}
