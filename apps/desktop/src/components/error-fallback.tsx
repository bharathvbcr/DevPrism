import type { FallbackProps } from "react-error-boundary";
import { SurfaceFallbackView } from "@/components/resilience/resilient-surface";
import { useCareerStore } from "@/stores/career-store";
import { useDocumentStore } from "@/stores/document-store";

export interface ErrorFallbackProps extends FallbackProps {
  onReload?: () => void;
}

function canReturnToProjectsSafe(): boolean {
  try {
    return Boolean(
      useDocumentStore.getState().projectRoot ||
        useCareerStore.getState().careerOpen,
    );
  } catch {
    return false;
  }
}

function returnToProjectsSafe(): void {
  try {
    useCareerStore.getState().closeCareer();
  } catch {
    // ignore store failure
  }
  try {
    useDocumentStore.getState().closeProject();
  } catch {
    // ignore store failure
  }
}

export function ErrorFallback({
  error,
  resetErrorBoundary,
  onReload,
}: ErrorFallbackProps) {
  const showBackToProjects = canReturnToProjectsSafe();

  return (
    <SurfaceFallbackView
      error={error}
      resetErrorBoundary={resetErrorBoundary}
      surfaceId="app-root"
      variant="root"
      title="Something went wrong"
      description="An unexpected error interrupted DevPrism. You can try again, save your unsaved files, or reload the app."
      primaryActionLabel="Try again"
      showSaveAndReload
      showBackToProjects={showBackToProjects}
      onBackToProjects={showBackToProjects ? returnToProjectsSafe : undefined}
      onReload={onReload}
    />
  );
}
