import { useState, useCallback, useEffect, useRef } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useTemplateStore } from "@/stores/template-store";
import { getTemplateById } from "@/lib/template-registry";
import { getTemplatePdfUrl } from "@/lib/template-preview-cache";
import { getMupdfClient } from "@/lib/mupdf/mupdf-client";
import type { PageSize } from "@/lib/mupdf/types";
import { createLogger } from "@/lib/debug/logger";
import { canUseAiAssist } from "@/lib/ai-assist";
import { useProjectCreationForm } from "@/hooks/use-project-creation-form";
import { ProjectCreationForm } from "@/components/project-creation-form";
import { WizardSetupChecklist } from "@/components/wizard-setup-checklist";

const log = createLogger("template-preview");

// ─── Helpers ───

// ─── Component ───

// Single-surface creation dialog: the template preview and the project
// details form (name, purpose, reference files, location) are shown side by
// side, so picking a template and creating the project is one continuous
// step instead of a stacked preview → details sequence.
export function TemplatePreview({
  onOpenSettings,
}: {
  onOpenSettings?: () => void;
} = {}) {
  const previewTemplateId = useTemplateStore((s) => s.previewTemplateId);
  const closePreview = useTemplateStore((s) => s.closePreview);
  const template = previewTemplateId
    ? (getTemplateById(previewTemplateId) ?? null)
    : null;

  // ── PDF preview state ──
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [isLandscape, setIsLandscape] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const docIdRef = useRef(0);
  const pageSizesRef = useRef<PageSize[]>([]);
  const loadGenRef = useRef(0);

  const focusReturnRef = useRef<HTMLElement | null>(null);

  const form = useProjectCreationForm({
    template,
    active: Boolean(previewTemplateId),
    resetKey: previewTemplateId,
    autoFocusDelayMs: 150,
    applySpaceCompileProfile: false,
    formatSuccessLabel: (name) => `Created "${name}"`,
    onCreated: closePreview,
  });

  // ── Dialog open/close ──
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        closePreview();
        setCurrentPage(1);
        setNumPages(0);
        setIsLandscape(false);
        setError(false);
        if (docIdRef.current > 0) {
          getMupdfClient()
            .closeDocument(docIdRef.current)
            .catch(() => {});
          docIdRef.current = 0;
        }
      }
    },
    [closePreview],
  );

  // Capture trigger element for focus return when dialog closes
  useEffect(() => {
    if (previewTemplateId) {
      const el = document.activeElement as HTMLElement | null;
      if (el && el !== document.body) focusReturnRef.current = el;
    }
  }, [previewTemplateId]);

  // ── PDF loading ──
  useEffect(() => {
    if (!previewTemplateId) return;

    const gen = ++loadGenRef.current;
    setLoading(true);
    setError(false);
    setNumPages(0);
    setCurrentPage(1);

    (async () => {
      try {
        const url = getTemplatePdfUrl(previewTemplateId);
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (gen !== loadGenRef.current) return;

        const client = getMupdfClient();
        if (docIdRef.current > 0) {
          await client.closeDocument(docIdRef.current).catch(() => {});
        }

        const docId = await client.openDocument(buffer);
        if (gen !== loadGenRef.current) {
          client.closeDocument(docId).catch(() => {});
          return;
        }
        docIdRef.current = docId;

        const count = await client.countPages(docId);
        if (gen !== loadGenRef.current) return;

        const sizes: PageSize[] = [];
        for (let i = 0; i < count; i++) {
          const size = await client.getPageSize(docId, i);
          if (gen !== loadGenRef.current) return;
          sizes.push(size);
        }

        pageSizesRef.current = sizes;
        setNumPages(count);
        setCurrentPage(1);
        if (sizes.length > 0) {
          setIsLandscape(sizes[0].width > sizes[0].height);
        }
        setLoading(false);
      } catch (err) {
        if (gen !== loadGenRef.current) return;
        log.warn("load error", { error: String(err) });
        setLoading(false);
        setError(true);
      }
    })();
  }, [previewTemplateId]);

  // ── Render current page ──
  useEffect(() => {
    if (
      docIdRef.current <= 0 ||
      numPages === 0 ||
      !canvasRef.current ||
      !containerRef.current
    )
      return;

    const pageIndex = currentPage - 1;
    const size = pageSizesRef.current[pageIndex];
    if (!size) return;

    setIsLandscape(size.width > size.height);

    const container = containerRef.current;
    const maxW = container.clientWidth - 48;
    const maxH = container.clientHeight - 48;
    const pageAspect = size.width / size.height;

    let displayW = maxW;
    let displayH = displayW / pageAspect;
    if (displayH > maxH) {
      displayH = maxH;
      displayW = displayH * pageAspect;
    }

    const dpr = window.devicePixelRatio || 1;
    const dpi = (displayW / size.width) * 72 * dpr;

    const client = getMupdfClient();
    client
      .drawPage(docIdRef.current, pageIndex, dpi)
      .then((imageData) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = imageData.width;
        canvas.height = imageData.height;
        canvas.style.width = `${displayW}px`;
        canvas.style.height = `${displayH}px`;
        const ctx = canvas.getContext("2d")!;
        ctx.putImageData(imageData, 0, 0);
      })
      .catch((err) => {
        log.warn("render error", { error: String(err) });
      });
  }, [currentPage, numPages, isLandscape]);

  // ── Page navigation ──
  const goToPrevPage = useCallback(
    () => setCurrentPage((p) => Math.max(1, p - 1)),
    [],
  );
  const goToNextPage = useCallback(
    () => setCurrentPage((p) => Math.min(numPages, p + 1)),
    [numPages],
  );

  useEffect(() => {
    if (!previewTemplateId) return;

    function handleKeyDown(e: KeyboardEvent) {
      // Don't hijack arrow keys while the user is typing in the form pane.
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToPrevPage();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goToNextPage();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [previewTemplateId, goToPrevPage, goToNextPage]);

  if (!template) return null;

  // ── Modal width: wide two-pane layout (preview beside details form) ──
  const modalWidth = isLandscape
    ? "w-[min(80rem,calc(100vw-3rem))]"
    : "w-[min(66rem,calc(100vw-4rem))]";

  return (
    <Dialog open={!!previewTemplateId} onOpenChange={handleOpenChange}>
      <DialogContent
        className={`flex h-[min(46rem,85vh)] max-w-none flex-col gap-0 overflow-hidden p-0 transition-[width] duration-300 sm:max-w-none ${modalWidth}`}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const el = focusReturnRef.current;
          if (el?.isConnected) el.focus();
        }}
      >
        <DialogHeader className="shrink-0 border-border border-b px-6 py-3">
          <div className="flex items-center gap-4 pr-8">
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-sm">{template.name}</DialogTitle>
              <DialogDescription className="mt-0.5 truncate text-xs">
                {template.description} — {template.documentClass}
                {template.packages.length > 0 &&
                  ` — ${template.packages.length} packages`}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* ── Left pane: template preview ── */}
          <div className="relative flex min-w-0 flex-1 flex-col border-border border-r">
            <div
              ref={containerRef}
              className="flex flex-1 items-center justify-center overflow-hidden bg-muted/30 p-6"
            >
              {loading && (
                <div className="flex w-full max-w-md flex-col gap-3 p-6">
                  <Skeleton className="aspect-[8.5/11] w-full rounded-md" />
                  <Skeleton className="h-3 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              )}
              {error && (
                <div className="flex flex-col items-center gap-2 text-muted-foreground">
                  <span className="text-sm">Preview not available</span>
                  <span className="text-xs opacity-60">
                    This template has no preview yet — you can still create a
                    project from it.
                  </span>
                </div>
              )}
              {!loading && !error && numPages > 0 && (
                <canvas ref={canvasRef} className="shadow-xl" />
              )}
            </div>

            {numPages > 0 && (
              <div className="flex shrink-0 items-center justify-center gap-3 border-border border-t bg-background py-2.5">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  onClick={goToPrevPage}
                  disabled={currentPage <= 1}
                  aria-label="Previous page"
                >
                  <ChevronLeftIcon className="size-4" />
                </Button>
                <span className="min-w-16 text-center text-muted-foreground text-xs tabular-nums">
                  {numPages > 1 ? `${currentPage} / ${numPages}` : "1 page"}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  onClick={goToNextPage}
                  disabled={currentPage >= numPages}
                  aria-label="Next page"
                >
                  <ChevronRightIcon className="size-4" />
                </Button>
              </div>
            )}
          </div>

          {/* ── Right pane: project details form ── */}
          <ProjectCreationForm
            form={form}
            variant="pane"
            namePlaceholder="e.g., conference-paper"
            idPrefix="template-preview"
            checklist={
              form.purpose.trim() && canUseAiAssist() ? (
                <WizardSetupChecklist
                  onOpenSettings={() => {
                    closePreview();
                    onOpenSettings?.();
                  }}
                />
              ) : null
            }
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
