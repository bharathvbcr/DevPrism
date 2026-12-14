import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  FileTextIcon,
  SpellCheckIcon,
  AlertCircleIcon,
  Loader2Icon,
  RefreshCwIcon,
  MinusIcon,
  PlusIcon,
  DownloadIcon,
  HistoryIcon,
  CrosshairIcon,
  ChevronUpIcon,
  ChevronDownIcon,
  MessageSquareIcon,
  LightbulbIcon,
  CopyIcon,
  CheckIcon,
  ZapIcon,
  MoonIcon,
  HighlighterIcon,
  Trash2Icon,
  ExpandIcon,
  SparklesIcon,
  ImageIcon,
  XIcon,
  MailIcon,
  TargetIcon,
  MoreVerticalIcon,
} from "lucide-react";
import { writeFile, mkdir, exists } from "@tauri-apps/plugin-fs";
import { join } from "@/lib/tauri/fs";
import {
  useDocumentStore,
  getPdfBytes,
  getCurrentPdfBytes,
  getCurrentPdfRootId,
  resolveTexRoot,
} from "@/stores/document-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import {
  inlineEditChatPrompt,
  runInlineEdit,
  canUseDirectInlineTransform,
  inlineEditSuccessMessage,
  type InlineEditAction,
} from "@/lib/inline-edit";
import { toast } from "sonner";
import {
  showWorkspaceError,
  showWorkspaceWarning,
} from "@/stores/workspace-banner-store";
import { isCompilableSource } from "@/lib/tauri/fs";

function findSourceSpan(
  content: string,
  selectedText: string,
  nearLine: number,
): { from: number; to: number } | null {
  const trimmed = selectedText.trim();
  if (!trimmed) return null;

  const lines = content.split("\n");
  const center = Math.max(0, Math.min(nearLine - 1, lines.length - 1));
  const searchLines = new Set<number>([center, center - 1, center + 1]);
  for (const li of searchLines) {
    if (li < 0 || li >= lines.length) continue;
    let offset = 0;
    for (let i = 0; i < li; i++) offset += lines[i].length + 1;
    const line = lines[li];
    const idx = line.indexOf(trimmed);
    if (idx >= 0) {
      return { from: offset + idx, to: offset + idx + trimmed.length };
    }
    const short = trimmed.slice(0, Math.min(48, trimmed.length));
    const shortIdx = line.indexOf(short);
    if (shortIdx >= 0) {
      return { from: offset + shortIdx, to: offset + shortIdx + short.length };
    }
  }

  const globalIdx = content.indexOf(
    trimmed.slice(0, Math.min(48, trimmed.length)),
  );
  if (globalIdx >= 0) {
    const len = Math.min(trimmed.length, content.length - globalIdx);
    return { from: globalIdx, to: globalIdx + len };
  }
  return null;
}
import { useSettingsStore } from "@/stores/settings-store";
import { isNativeBackend } from "@/lib/agent-backend";
import {
  canUseAiAssist,
  explainCompileErrorsStream,
  summarizeSection,
} from "@/lib/ai-assist";
import { aiCaption } from "@/lib/ai-extras";
import {
  clearCompileRootPreference,
  FOLLOW_EDITOR_COMPILE_ROOT,
  resolvePreviewCompileRoot,
  setCompileRootPreference,
} from "@/lib/compile-root-preference";
import { Button } from "@/components/ui/button";
import { ToolbarGroup } from "@/components/ui/toolbar-group";
import {
  PDF_TOOLBAR_GROUP,
  PDF_TOOLBAR_HINT,
  PDF_TOOLBAR_MUTED,
} from "./pdf-toolbar-styles";
import { cn } from "@/lib/utils";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverAnchor,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HistoryPanel } from "@/components/workspace/history-panel";
import { CompilerSelect } from "@/components/workspace/preview/compiler-select";
import {
  synctexEdit,
  buildCompileFixPrompt,
  getLatexBuildReport,
  parseCompileErrors,
  type LatexBuildReport,
} from "@/lib/latex-compiler";
import { jumpToFileLine } from "@/lib/editor/jump-to-file-line";
import {
  getAllTypstDiagnostics,
  typstDiagnosticsRegistry,
  type TypstDiagnostic,
} from "@/lib/typst-diagnostics";
import { type CompileRootOption } from "@/lib/compile-targets";
import { useCompileRoots } from "@/stores/document-selectors";
import { typstSyncInverse } from "@/lib/typst-project";
import { runCompile } from "@/lib/compile-orchestrator";
import {
  createAutoCompileScheduler,
  type AutoCompileScheduler,
} from "@/lib/auto-compile";
import { ErrorBoundary } from "react-error-boundary";
import { ErrorTechnicalDetails } from "@/components/error-technical-details";
import {
  SelectionToolbar,
  type ToolbarAction,
} from "@/components/workspace/editor/selection-toolbar";
import { saveProjectFile } from "@/lib/platform-dialog";
import {
  PdfViewer,
  type PdfTextSelection,
  type CaptureResult,
} from "./pdf-viewer";
import {
  useAnnotationStore,
  getHighlightsForRoot,
  getHighlightColor,
  HIGHLIGHT_COLORS,
} from "@/stores/annotation-store";
import { getMupdfClient } from "@/lib/mupdf/mupdf-client";
import { getOrOpenDocument } from "@/lib/mupdf/pdf-doc-cache";
import type { StructuredTextData } from "@/lib/mupdf/types";
import { createLogger } from "@/lib/debug/logger";
import {
  type FitMode,
  ZOOM_OPTIONS,
  clampScale,
  computeFitScale,
  settleScale,
  settleSize,
  zoomSelectValue,
} from "@/lib/pdf-zoom";
import { scratchSuffix } from "@/lib/unique-id";

const log = createLogger("pdf-preview");

/** Per-root zoom state cache: rootFileId -> { scale, fitMode } */
const zoomCache = new Map<string, { scale: number; fitMode: FitMode }>();

/** Max number of PdfViewer instances kept alive simultaneously. */
const MAX_ALIVE_VIEWERS = 5;

/** Clear zoom cache (e.g., on project close). */
export function clearZoomCache(): void {
  zoomCache.clear();
}

const IS_MAC =
  typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
const COMPILE_HINT = IS_MAC ? "⌘↵" : "Ctrl+Enter";
const CAPTURE_HINT = IS_MAC ? "Cmd+X" : "Ctrl+X";
const SYNCTEX_HINT = IS_MAC ? "⌘+click" : "Ctrl+click";

/** Max characters of extracted PDF text fed to the summarizer. */
const SUMMARY_TEXT_CAP = 8000;
export const PREVIEW_PILL_HIDE_MS = 2000;
/** Container width below which secondary toolbar actions collapse into the More menu. */
export const TOOLBAR_OVERFLOW_THRESHOLD_PX = 720;

type CompileRootKind = "main" | "cover-letter" | "other";

function getCompileRootPresentation(root: CompileRootOption): {
  title: string;
  subtitle: string;
  kind: CompileRootKind;
} {
  const fileName = root.targetPath.split("/").pop() ?? root.label;
  if (root.label.startsWith("Main (")) {
    return { title: "Main document", subtitle: fileName, kind: "main" };
  }
  if (root.label.startsWith("Cover letter (")) {
    return { title: "Cover letter", subtitle: fileName, kind: "cover-letter" };
  }
  const baseName = fileName.replace(/\.tex$/i, "");
  return {
    title: baseName,
    subtitle: root.targetPath,
    kind: "other",
  };
}

/**
 * Sits next to the page count, because that is where a page count that
 * disagrees with Overleaf is noticed.
 *
 * The bundled engine is XeTeX; Overleaf and most `latexmk` setups default to
 * pdfLaTeX. They break lines differently — most consequentially, `microtype`
 * only performs font expansion under pdfTeX/LuaTeX — so the same source can run
 * a page longer here. That is a property of the engine, not something the app
 * can typeset away, so the badge names the cause rather than hiding it.
 */
export function PaginationFidelityBadge({
  report,
  onOpenChange,
}: {
  report: LatexBuildReport | null;
  onOpenChange?: (open: boolean) => void;
}) {
  if (!report || report.fidelity.length === 0) return null;
  return (
    <Popover onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
          title="Page count may differ from other LaTeX toolchains"
          aria-label={`Pagination notice: ${report.fidelity.length} reason${
            report.fidelity.length === 1 ? "" : "s"
          } this build may differ from other LaTeX toolchains`}
        >
          <AlertCircleIcon className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 space-y-2 text-sm">
        <p className="font-medium">Pagination may differ elsewhere</p>
        <p className="text-muted-foreground text-xs">
          Typeset with {report.engine}
          {report.pages !== null ? ` · ${report.pages} pages` : ""}
          {report.requestedEngine
            ? ` · document requests ${report.requestedEngine}`
            : ""}
        </p>
        <ul className="list-disc space-y-1.5 pl-4 text-muted-foreground text-xs">
          {report.fidelity.map((note) => (
            <li key={note.code}>{note.message}</li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function CompileRootIcon({
  kind,
  className,
}: {
  kind: CompileRootKind;
  className?: string;
}) {
  const Icon = kind === "cover-letter" ? MailIcon : FileTextIcon;
  return (
    <Icon className={cn("size-3.5 shrink-0", PDF_TOOLBAR_MUTED, className)} />
  );
}

function CompilePreviewTargetTrigger({
  root,
  hasError,
}: {
  root: CompileRootOption;
  hasError: boolean;
}) {
  const presentation = getCompileRootPresentation(root);
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-left">
      <CompileRootIcon kind={presentation.kind} />
      <div className="min-w-0 truncate @[42rem]/pv:text-sm text-xs leading-none">
        <span className="@[42rem]/pv:inline hidden font-medium text-foreground">
          {presentation.title}
        </span>
        <span className={cn("@[42rem]/pv:inline hidden", PDF_TOOLBAR_MUTED)}>
          {" "}
          ·{" "}
        </span>
        <span className="@[42rem]/pv:font-normal font-medium @[42rem]/pv:text-muted-foreground text-foreground">
          {presentation.subtitle}
        </span>
      </div>
      {hasError && (
        <AlertCircleIcon
          className="size-3.5 shrink-0 text-destructive-text"
          aria-label="Compile error on this target"
        />
      )}
    </div>
  );
}

function CompilePreviewTargetItem({
  root,
  hasError,
}: {
  root: CompileRootOption;
  hasError: boolean;
}) {
  const presentation = getCompileRootPresentation(root);
  return (
    <div className="flex min-w-0 items-start gap-2.5 py-0.5">
      <CompileRootIcon kind={presentation.kind} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-medium text-foreground">
            {presentation.title}
          </span>
          {hasError && (
            <span className="shrink-0 rounded-full bg-destructive/10 px-1.5 py-0.5 font-medium text-[10px] text-destructive-text">
              Error
            </span>
          )}
        </div>
        <div className={cn("truncate text-xs", PDF_TOOLBAR_MUTED)}>
          {presentation.subtitle}
        </div>
      </div>
    </div>
  );
}

/** Flatten MuPDF structured text into a plain paragraph string. */
function flattenPageText(data: StructuredTextData): string {
  const lines: string[] = [];
  for (const block of data.blocks) {
    for (const line of block.lines) {
      const t = line.text?.trim();
      if (t) lines.push(t);
    }
  }
  return lines.join("\n");
}

export function PdfPreview() {
  const autoCompile = useSettingsStore((s) => s.autoCompile);
  const setAutoCompile = useSettingsStore((s) => s.setAutoCompile);
  const pdfDarkMode = useSettingsStore((s) => s.pdfDarkMode);
  const setPdfDarkMode = useSettingsStore((s) => s.setPdfDarkMode);
  const pdfRevision = useDocumentStore((s) => s.pdfRevision);
  const compileError = useDocumentStore((s) => s.compileError);
  const isCompiling = useDocumentStore((s) => s.isCompiling);
  const isSaving = useDocumentStore((s) => s.isSaving);
  const setPdfData = useDocumentStore((s) => s.setPdfData);
  const setCompileError = useDocumentStore((s) => s.setCompileError);
  const setIsCompiling = useDocumentStore((s) => s.setIsCompiling);
  const setCompiledPageCount = useDocumentStore((s) => s.setCompiledPageCount);
  const forwardSyncPulse = useDocumentStore((s) => s.forwardSyncPulse);
  const setForwardSyncPulse = useDocumentStore((s) => s.setForwardSyncPulse);
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const saveAllFiles = useDocumentStore((s) => s.saveAllFiles);
  const setActiveFile = useDocumentStore((s) => s.setActiveFile);
  const activeFileType = useDocumentStore(
    (s) => s.files.find((f) => f.id === s.activeFileId)?.type ?? "tex",
  );
  const activeFileRelativePath = useDocumentStore(
    (s) => s.files.find((f) => f.id === s.activeFileId)?.relativePath ?? null,
  );
  // "a source the preview can build" — true for LaTeX and Typst alike.
  const isTexActive = isCompilableSource(activeFileType);
  const requestJumpToPosition = useDocumentStore(
    (s) => s.requestJumpToPosition,
  );

  const [pdfError, setPdfError] = useState<string | null>(null);
  const [copiedError, setCopiedError] = useState(false);
  const [typstDiags, setTypstDiags] = useState<TypstDiagnostic[]>(() =>
    getAllTypstDiagnostics(),
  );
  useEffect(() => {
    setTypstDiags(getAllTypstDiagnostics());
    return typstDiagnosticsRegistry.subscribe(() => {
      setTypstDiags(getAllTypstDiagnostics());
    });
  }, []);
  const [compileExplanation, setCompileExplanation] = useState<string | null>(
    null,
  );
  const [explainingCompile, setExplainingCompile] = useState(false);
  const aiCompileAssist = useSettingsStore((s) => s.aiCompileAssist);
  const agentBackend = useSettingsStore((s) => s.agentBackend);
  const isNative = isNativeBackend(agentBackend);
  const aiSummarize = useSettingsStore((s) => s.aiSummarize);
  const aiVisionCaption = useSettingsStore((s) => s.aiVisionCaption);
  const [pageSummary, setPageSummary] = useState<string | null>(null);
  const [summarizing, setSummarizing] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryScope, setSummaryScope] = useState<"page" | "document">("page");
  const summaryRequestRef = useRef(0);
  // AI vision caption for the most recently captured region. Holds the
  // captured PNG (data URL) + page so a small post-capture callout can offer
  // "Caption with AI". Cancellation-safe via captionRequestRef.
  const [capturedRegion, setCapturedRegion] = useState<{
    dataUrl: string;
    pageNumber: number;
  } | null>(null);
  const [caption, setCaption] = useState<string | null>(null);
  const [captioning, setCaptioning] = useState(false);
  const [captionCopied, setCaptionCopied] = useState(false);
  const captionRequestRef = useRef(0);
  // Invalidates any in-flight compile-error explanation stream so stale
  // fragments can't repopulate the panel after a retry / new compile.
  const explainRequestRef = useRef(0);
  const [numPages, setNumPages] = useState<number>(0);
  /** Engine + fidelity notes for the last successful compile (see the badge
   *  next to the page count). */
  const [buildReport, setBuildReport] = useState<LatexBuildReport | null>(null);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageInputValue, setPageInputValue] = useState<string>("1");
  const [isEditingPage, setIsEditingPage] = useState(false);
  const pageInputRef = useRef<HTMLInputElement>(null);
  const [previewPillVisible, setPreviewPillVisible] = useState(false);
  const [isPillHovered, setIsPillHovered] = useState(false);
  const [isPillFocused, setIsPillFocused] = useState(false);
  const [zoomSelectOpen, setZoomSelectOpen] = useState(false);
  const [fidelityPopoverOpen, setFidelityPopoverOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const pendingPopoverOpenRef = useRef(false);
  const previewPillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const scrollToPageRef = useRef<((page: number) => void) | null>(null);
  const [scale, setScale] = useState<number>(1.0);
  const [captureMode, setCaptureMode] = useState(false);
  const [fitMode, setFitMode] = useState<FitMode>(null);
  const [containerSize, setContainerSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [firstPageSize, setFirstPageSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const hasInitialCompile = useRef(false);
  const initialized = useDocumentStore((s) => s.initialized);

  // Drop any stale AI explanation when the compile error changes (fresh
  // compile / retry / root switch) so it never lingers across failures.
  useEffect(() => {
    // Also invalidate any in-flight explanation stream so its remaining
    // fragments can't repopulate the panel after the error changes.
    explainRequestRef.current++;
    setCompileExplanation(null);
  }, [compileError]);

  // Derive pdfData from external cache, re-read whenever pdfRevision bumps
  const pdfData = useMemo(() => getCurrentPdfBytes(), [pdfRevision]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep-alive: track which root files have PdfViewer instances alive (LRU order)
  const compileRoots = useCompileRoots();
  const compileErrorCache = useDocumentStore((s) => s.compileErrorCache);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  const resolvedPreviewRootId = useDocumentStore((s) =>
    resolvePreviewCompileRoot(s.projectRoot, s.activeFileId, s.files),
  );

  const currentRootFileId = useMemo(() => {
    // Prefer the root actually driving getCurrentPdfBytes() so highlights,
    // forward-sync pulses, and the visible PdfViewer stay aligned.
    return getCurrentPdfRootId() ?? resolvedPreviewRootId;
  }, [pdfRevision, resolvedPreviewRootId]);
  const currentCompileRoot = useMemo(
    () => compileRoots.find((r) => r.rootId === currentRootFileId) ?? null,
    [compileRoots, currentRootFileId],
  );
  const currentCompileRootHasError = Boolean(
    currentRootFileId && compileErrorCache.get(currentRootFileId),
  );
  const pinnedCompileRootPref = useSettingsStore((s) =>
    projectRoot ? (s.compileRootByProject[projectRoot] ?? null) : null,
  );
  const previewTargetPinned = Boolean(
    pinnedCompileRootPref &&
      compileRoots.some((root) => root.rootId === pinnedCompileRootPref),
  );
  const [aliveOrder, setAliveOrder] = useState<string[]>([]);
  const [showStaleErrorDetails, setShowStaleErrorDetails] = useState(false);
  const prevRootRef = useRef(currentRootFileId);

  // Save/restore zoom state per root file on switch
  useEffect(() => {
    const prev = prevRootRef.current;
    if (prev && prev !== currentRootFileId) {
      // Save previous root's zoom
      zoomCache.set(prev, { scale, fitMode });
      // Cancel any in-flight summarize/caption for the previous document so a
      // stale result can't display against the newly switched-to root.
      summaryRequestRef.current++;
      captionRequestRef.current++;
      setPageSummary(null);
      setSummaryOpen(false);
      setSummarizing(false);
      setCaption(null);
      setCaptioning(false);
      setCapturedRegion(null);
      setContainerSize(null);
      setFirstPageSize(null);
    }
    // Restore new root's zoom (or reset when uncached after a switch).
    const cached = zoomCache.get(currentRootFileId);
    if (cached) {
      setScale((s) => settleScale(s, cached.scale));
      setFitMode((f) => (f === cached.fitMode ? f : cached.fitMode));
    } else if (prev && prev !== currentRootFileId) {
      setScale((s) => settleScale(s, 1));
      setFitMode((f) => (f === null ? f : null));
    }
    prevRootRef.current = currentRootFileId;
  }, [currentRootFileId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update alive set when active root changes and has PDF data
  useEffect(() => {
    if (!currentRootFileId || !pdfData) return;
    setAliveOrder((prev) => {
      if (prev[0] === currentRootFileId) return prev; // already at front
      const without = prev.filter((id) => id !== currentRootFileId);
      return [currentRootFileId, ...without].slice(0, MAX_ALIVE_VIEWERS);
    });
  }, [currentRootFileId, pdfData]);

  // PDF text selection toolbar
  const [pdfSelection, setPdfSelection] = useState<PdfTextSelection | null>(
    null,
  );
  const previewContainerRef = useRef<HTMLDivElement>(null);

  const showCapturedRegionCallout = Boolean(
    capturedRegion && aiVisionCaption && canUseAiAssist(),
  );
  const isCompactToolbar =
    previewWidth !== null && previewWidth < TOOLBAR_OVERFLOW_THRESHOLD_PX;
  const isPillInteractionActive =
    isPillHovered ||
    isPillFocused ||
    isEditingPage ||
    zoomSelectOpen ||
    fidelityPopoverOpen;
  const isPillInteractionActiveRef = useRef(isPillInteractionActive);
  isPillInteractionActiveRef.current = isPillInteractionActive;

  useEffect(() => {
    const el = previewContainerRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.getBoundingClientRect().width || el.clientWidth;
      if (width > 0) {
        setPreviewWidth((prev) => (prev === width ? prev : width));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const width =
        entry?.contentRect.width ||
        el.getBoundingClientRect().width ||
        el.clientWidth;
      if (width > 0) {
        setPreviewWidth((prev) => (prev === width ? prev : width));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const clearPreviewPillTimer = useCallback(() => {
    if (previewPillTimerRef.current) {
      clearTimeout(previewPillTimerRef.current);
      previewPillTimerRef.current = null;
    }
  }, []);

  const schedulePreviewPillHide = useCallback(() => {
    clearPreviewPillTimer();
    if (isPillInteractionActiveRef.current) return;
    previewPillTimerRef.current = setTimeout(() => {
      if (!isPillInteractionActiveRef.current) {
        setPreviewPillVisible(false);
      }
      previewPillTimerRef.current = null;
    }, PREVIEW_PILL_HIDE_MS);
  }, [clearPreviewPillTimer]);

  const bumpPreviewPill = useCallback(() => {
    setPreviewPillVisible(true);
    schedulePreviewPillHide();
  }, [schedulePreviewPillHide]);

  useEffect(() => {
    if (isPillInteractionActive) {
      setPreviewPillVisible(true);
      clearPreviewPillTimer();
    } else if (previewPillVisible) {
      schedulePreviewPillHide();
    }
  }, [
    isPillInteractionActive,
    previewPillVisible,
    clearPreviewPillTimer,
    schedulePreviewPillHide,
  ]);

  useEffect(() => {
    if (!isEditingPage) return;
    const input = pageInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [isEditingPage]);

  useEffect(() => {
    if (!pdfData || captureMode || showCapturedRegionCallout) {
      setIsPillHovered(false);
      setIsPillFocused(false);
      setZoomSelectOpen(false);
      setFidelityPopoverOpen(false);
    }
  }, [pdfData, captureMode, showCapturedRegionCallout]);

  useEffect(() => {
    return () => {
      clearPreviewPillTimer();
    };
  }, [clearPreviewPillTimer]);

  // Highlight annotations
  const addHighlight = useAnnotationStore((s) => s.addHighlight);
  const activeColorId = useAnnotationStore((s) => s.activeColorId);
  const setActiveColor = useAnnotationStore((s) => s.setActiveColor);
  const clearHighlights = useAnnotationStore((s) => s.clearHighlights);
  const removeHighlight = useAnnotationStore((s) => s.removeHighlight);
  const highlightCount = useAnnotationStore((s) =>
    currentRootFileId
      ? (s.highlightsByRoot[currentRootFileId]?.length ?? 0)
      : 0,
  );
  const [isExporting, setIsExporting] = useState(false);

  /** Turn the current PDF text selection into a highlight in the active color.
   *  Shared by the selection toolbar action and the keyboard shortcut. */
  const highlightCurrentSelection = useCallback(() => {
    const sel = pdfSelection;
    if (!sel) return;
    setPdfSelection(null);
    window.getSelection()?.removeAllRanges();
    if (!currentRootFileId || sel.quads.length === 0) {
      showWorkspaceWarning(
        "Could not highlight selection",
        "Try selecting text in the PDF again.",
        { dedupeKey: "pdf-highlight-failed" },
      );
      return;
    }
    const color = getHighlightColor(activeColorId);
    const before = getHighlightsForRoot(currentRootFileId).length;
    addHighlight(currentRootFileId, {
      pageIndex: sel.pageNumber - 1,
      colorId: color.id,
      rgb: color.rgb,
      css: color.css,
      quads: sel.quads,
      text: sel.text,
    });
    const added = getHighlightsForRoot(currentRootFileId)[before];
    if (added) {
      toast("Highlighted", {
        action: {
          label: "Undo",
          onClick: () => removeHighlight(currentRootFileId, added.id),
        },
      });
    }
  }, [
    pdfSelection,
    currentRootFileId,
    activeColorId,
    addHighlight,
    removeHighlight,
  ]);

  const handleTextClick = useCallback(
    (text: string) => {
      const content = useDocumentStore.getState().content;
      let index = content.indexOf(text);
      if (index === -1) {
        const cleanText = text.replace(/[{}\\$]/g, "");
        if (cleanText.length > 2) index = content.indexOf(cleanText);
      }
      if (index === -1 && text.length > 5) {
        const words = text.split(/\s+/).filter((w) => w.length > 3);
        for (const word of words) {
          index = content.indexOf(word);
          if (index !== -1) break;
        }
      }
      if (index !== -1) requestJumpToPosition(index);
    },
    [requestJumpToPosition],
  );

  const handleSynctexClick = useCallback(
    async (page: number, x: number, y: number) => {
      if (!projectRoot) return;
      const result =
        currentCompileRoot?.engine === "typst"
          ? await typstSyncInverse(
              projectRoot,
              currentCompileRoot.targetPath,
              page,
              x,
              y,
            )
          : await synctexEdit(projectRoot, page, x, y);
      if (!result) return;

      const state = useDocumentStore.getState();
      const normalize = (p: string) =>
        p.replace(/\\/g, "/").replace(/^\.\//, "");
      const normalizedTarget = normalize(result.file);
      const targetFile = state.files.find(
        (f) => normalize(f.relativePath) === normalizedTarget,
      );
      if (!targetFile) return;

      const needsSwitch = state.activeFileId !== targetFile.id;
      if (needsSwitch) {
        setActiveFile(targetFile.id);
      }

      const fileContent = targetFile.content ?? "";
      const fileLines = fileContent.split("\n");
      const targetLine = Math.max(1, Math.min(result.line, fileLines.length));
      let offset = 0;
      for (let i = 0; i < targetLine - 1; i++) {
        offset += fileLines[i].length + 1;
      }
      if (result.column > 0) {
        offset += Math.min(
          result.column,
          fileLines[targetLine - 1]?.length ?? 0,
        );
      }

      if (needsSwitch) {
        setTimeout(() => requestJumpToPosition(offset), 100);
      } else {
        requestJumpToPosition(offset);
      }
    },
    [projectRoot, currentCompileRoot, setActiveFile, requestJumpToPosition],
  );

  // Resolved source location from synctex
  const [resolvedSource, setResolvedSource] = useState<{
    file: string;
    line: number;
    column: number;
  } | null>(null);

  const handleTextSelect = useCallback((selection: PdfTextSelection | null) => {
    setPdfSelection(selection);
    setResolvedSource(null);
  }, []);

  // When PDF selection changes, resolve source via synctex or Typst inverse sync
  useEffect(() => {
    if (!pdfSelection || !projectRoot) return;
    let cancelled = false;
    const lookup =
      currentCompileRoot?.engine === "typst"
        ? typstSyncInverse(
            projectRoot,
            currentCompileRoot.targetPath,
            pdfSelection.pageNumber,
            pdfSelection.pdfX,
            pdfSelection.pdfY,
          )
        : synctexEdit(
            projectRoot,
            pdfSelection.pageNumber,
            pdfSelection.pdfX,
            pdfSelection.pdfY,
          );
    lookup
      .then((result) => {
        if (cancelled || !result) return;
        setResolvedSource(result);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pdfSelection, projectRoot, currentCompileRoot]);

  const pdfContextLabel = resolvedSource
    ? `~@${resolvedSource.file}:${resolvedSource.line}`
    : pdfSelection
      ? `~@PDF page ${pdfSelection.pageNumber}`
      : "";

  const navigateToSource = useCallback(() => {
    if (!resolvedSource) return;
    const state = useDocumentStore.getState();
    const normalize = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
    const normalizedTarget = normalize(resolvedSource.file);
    const targetFile = state.files.find(
      (f) => normalize(f.relativePath) === normalizedTarget,
    );
    if (!targetFile) return;

    const needsSwitch = state.activeFileId !== targetFile.id;
    if (needsSwitch) setActiveFile(targetFile.id);

    const fileContent = targetFile.content ?? "";
    const fileLines = fileContent.split("\n");
    const targetLine = Math.max(
      1,
      Math.min(resolvedSource.line, fileLines.length),
    );
    let offset = 0;
    for (let i = 0; i < targetLine - 1; i++) {
      offset += fileLines[i].length + 1;
    }
    if (resolvedSource.column > 0) {
      offset += Math.min(
        resolvedSource.column,
        fileLines[targetLine - 1]?.length ?? 0,
      );
    }

    if (needsSwitch) {
      setTimeout(() => requestJumpToPosition(offset), 100);
    } else {
      requestJumpToPosition(offset);
    }
  }, [resolvedSource, setActiveFile, requestJumpToPosition]);

  const buildPdfContext = useCallback(
    (text: string) => {
      const locationNote = resolvedSource
        ? `near ${resolvedSource.file}:${resolvedSource.line}`
        : pdfSelection
          ? `PDF page ${pdfSelection.pageNumber}`
          : "PDF";
      return `[Selected from PDF output, approximate source location: ${locationNote}]\n${text}`;
    },
    [resolvedSource, pdfSelection],
  );

  const handlePdfToolbarSendPrompt = useCallback(
    (prompt: string) => {
      if (!pdfSelection) return;
      const label = pdfContextLabel;
      const sel = pdfSelection;
      setPdfSelection(null);
      window.getSelection()?.removeAllRanges();
      useClaudeChatStore.getState().sendPrompt(prompt, {
        label,
        filePath: resolvedSource?.file ?? "document.pdf",
        selectedText: buildPdfContext(sel.text),
      });
    },
    [pdfSelection, pdfContextLabel, resolvedSource, buildPdfContext],
  );

  const pdfToolbarActions: ToolbarAction[] = useMemo(
    () => [
      {
        id: "pdf-highlight",
        label: "Highlight",
        icon: <HighlighterIcon className="size-4" />,
        hint: IS_MAC ? "⇧⌘H" : "Ctrl+Shift+H",
      },
      {
        id: "pdf-comment",
        label: "Comment",
        icon: <MessageSquareIcon className="size-4" />,
      },
      {
        id: "pdf-suggest",
        label: "Suggest",
        icon: <LightbulbIcon className="size-4" />,
      },
      {
        id: "rephrase",
        label: "Rephrase",
        icon: <RefreshCwIcon className="size-4" />,
      },
      {
        id: "expand",
        label: "Expand",
        icon: <ExpandIcon className="size-4" />,
      },
      {
        id: "proofread",
        label: "Proofread",
        icon: <SpellCheckIcon className="size-4" />,
      },
      {
        id: "navigate",
        label: "Navigate to source",
        icon: <FileTextIcon className="size-4" />,
        hint: "dbl-click",
      },
    ],
    [],
  );

  const handlePdfToolbarAction = useCallback(
    (actionId: string) => {
      if (!pdfSelection) return;
      const label = pdfContextLabel;
      const sel = pdfSelection;

      // --- Highlight the selected text (persisted + exported as a real
      //     PDF Highlight annotation) ---
      if (actionId === "pdf-highlight") {
        highlightCurrentSelection();
        return;
      }

      // --- New: PDF-side commenting on selected text ---
      if (actionId === "pdf-comment" || actionId === "pdf-suggest") {
        if (!resolvedSource) {
          showWorkspaceError(
            "Source not found",
            "Couldn't locate the source for this PDF selection. Try again, or use Navigate to jump first.",
            { dedupeKey: "pdf-synctex-selection" },
          );
          return;
        }
        const normalize = (p: string) =>
          p.replace(/\\/g, "/").replace(/^\.\//, "");
        const target = useDocumentStore
          .getState()
          .files.find(
            (f) => normalize(f.relativePath) === normalize(resolvedSource.file),
          );
        if (!target) {
          showWorkspaceError(
            "Source not in project",
            `The PDF selection maps to ${resolvedSource.file}, which is not part of this project.`,
            { dedupeKey: `missing-source:${resolvedSource.file}` },
          );
          return;
        }
        const fileContent = target.content ?? "";
        const lines = fileContent.split("\n");
        const lineIdx = Math.max(
          0,
          Math.min(resolvedSource.line - 1, lines.length - 1),
        );
        const line = lines[lineIdx] ?? "";

        // Compute absolute offset of the start of the synctex line
        let lineStartOffset = 0;
        for (let i = 0; i < lineIdx; i++)
          lineStartOffset += lines[i].length + 1;

        // Try to find the selected text within the resolved line. Fall back
        // to anchoring on the whole line if not found.
        const selText = sel.text.trim();
        let charStart = lineStartOffset;
        let charEnd = lineStartOffset + line.length;
        let quoted = line;
        if (selText) {
          const idx = line.indexOf(selText);
          if (idx >= 0) {
            charStart = lineStartOffset + idx;
            charEnd = charStart + selText.length;
            quoted = selText;
          }
        }

        // Switch to the target file if needed, then dispatch
        const needsSwitch =
          useDocumentStore.getState().activeFileId !== target.id;
        if (needsSwitch) setActiveFile(target.id);

        setPdfSelection(null);
        window.getSelection()?.removeAllRanges();

        const dispatchEvent = () => {
          window.dispatchEvent(
            new CustomEvent("comments:start-from-pdf", {
              detail: {
                mode: actionId === "pdf-suggest" ? "suggestion" : "comment",
                filePath: target.relativePath,
                anchor: {
                  line_start: lineIdx + 1,
                  line_end: lineIdx + 1,
                  char_start: charStart,
                  char_end: charEnd,
                  quoted_text: quoted,
                },
              },
            }),
          );
        };
        if (needsSwitch) setTimeout(dispatchEvent, 100);
        else dispatchEvent();
        return;
      }

      setPdfSelection(null);
      window.getSelection()?.removeAllRanges();
      if (
        actionId === "proofread" ||
        actionId === "rephrase" ||
        actionId === "expand"
      ) {
        const action = actionId as InlineEditAction;
        const runChatFallback = () => {
          useClaudeChatStore
            .getState()
            .sendPrompt(inlineEditChatPrompt(action), {
              label,
              filePath: resolvedSource?.file ?? "document.pdf",
              selectedText: buildPdfContext(sel.text),
            });
        };

        if (canUseDirectInlineTransform() && resolvedSource) {
          const normalize = (p: string) =>
            p.replace(/\\/g, "/").replace(/^\.\//, "");
          const normalizedTarget = normalize(resolvedSource.file);
          const targetFile = useDocumentStore
            .getState()
            .files.find((f) => normalize(f.relativePath) === normalizedTarget);
          const fileContent = targetFile?.content;
          if (targetFile && fileContent) {
            const span = findSourceSpan(
              fileContent,
              sel.text,
              resolvedSource.line,
            );
            if (span) {
              void (async () => {
                try {
                  const mode = await runInlineEdit({
                    action,
                    selection: {
                      filePath: targetFile.relativePath,
                      absolutePath: targetFile.absolutePath,
                      content: fileContent,
                      from: span.from,
                      to: span.to,
                      selectedText: fileContent.slice(span.from, span.to),
                      contextLabel: label,
                    },
                  });
                  if (mode === "applied") {
                    toast.success(inlineEditSuccessMessage(action));
                  }
                } catch (err) {
                  showWorkspaceError(
                    "PDF AI edit failed",
                    err instanceof Error
                      ? err.message
                      : "The edit could not be applied.",
                    { dedupeKey: "pdf-ai-edit" },
                  );
                  runChatFallback();
                }
              })();
              return;
            }
          }
        }
        runChatFallback();
      } else if (actionId === "navigate") {
        navigateToSource();
      }
    },
    [
      pdfSelection,
      pdfContextLabel,
      resolvedSource,
      navigateToSource,
      buildPdfContext,
      setActiveFile,
      highlightCurrentSelection,
    ],
  );

  const handlePdfToolbarDismiss = useCallback(() => {
    setPdfSelection(null);
    window.getSelection()?.removeAllRanges();
  }, []);

  const pdfToolbarPosition = (() => {
    if (!pdfSelection || !previewContainerRef.current) return null;
    const containerRect = previewContainerRef.current.getBoundingClientRect();
    const relTop = pdfSelection.position.top - containerRect.top + 4;
    const relLeft = Math.max(
      8,
      Math.min(
        pdfSelection.position.left - containerRect.left,
        containerRect.width - 272,
      ),
    );
    return { top: relTop, left: relLeft };
  })();

  useEffect(() => {
    if (hasInitialCompile.current) return;
    if (!initialized || !projectRoot) return;
    if (pdfData || isCompiling || compileError) return;

    hasInitialCompile.current = true;

    // Forced: there is no PDF yet, and the orchestrator's up-to-date guard
    // would otherwise skip a project whose generation happens to match a stamp
    // carried over from a previous root.
    void runCompile({ force: true, reason: "initial" });
  }, [
    initialized,
    projectRoot,
    pdfData,
    isCompiling,
    compileError,
    setIsCompiling,
    setPdfData,
    setCompileError,
    saveAllFiles,
  ]);

  // Recompute scale when fit mode is active and container/page size changes.
  // `settleScale` swallows sub-threshold updates so a scrollbar-induced resize
  // can't ping-pong scale <-> containerSize forever (React error #185).
  useEffect(() => {
    const newScale = computeFitScale(fitMode, containerSize, firstPageSize);
    if (newScale === null) return;
    setScale((prev) => settleScale(prev, newScale));
  }, [fitMode, containerSize, firstPageSize]);

  const zoomIn = () => {
    setFitMode(null);
    setScale((s) => clampScale(s + 0.1));
    bumpPreviewPill();
  };
  const zoomOut = () => {
    setFitMode(null);
    setScale((s) => clampScale(s - 0.1));
    bumpPreviewPill();
  };

  const handleExport = async () => {
    const currentPdf = getCurrentPdfBytes();
    if (!currentPdf) return;
    const highlights = currentRootFileId
      ? getHighlightsForRoot(currentRootFileId)
      : [];
    const mainFile = useDocumentStore
      .getState()
      .files.find((f) => f.name === "main.tex" || f.name === "document.tex");
    const baseName = mainFile
      ? mainFile.name.replace(/\.tex$/, "")
      : "document";
    const defaultName =
      highlights.length > 0 ? `${baseName}-annotated.pdf` : `${baseName}.pdf`;
    const filePath = await saveProjectFile({
      title: "Export PDF",
      defaultPath: defaultName,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!filePath) return;

    // No highlights → export the compiled PDF as-is.
    if (highlights.length === 0) {
      await writeFile(filePath, new Uint8Array(currentPdf));
      return;
    }

    // Apply highlights as real PDF annotations on a fresh copy of the bytes.
    setIsExporting(true);
    try {
      const copy = new Uint8Array(currentPdf.length);
      copy.set(currentPdf);
      const annotated = await getMupdfClient().exportAnnotatedPdf(
        copy.buffer,
        highlights.map((h) => ({
          pageIndex: h.pageIndex,
          color: h.rgb,
          opacity: 0.4,
          quads: h.quads,
          note: h.note?.trim() ? h.note : h.text,
        })),
      );
      await writeFile(filePath, new Uint8Array(annotated));
    } catch (err) {
      log.error("Annotated export failed", { error: String(err) });
      const message =
        err instanceof Error
          ? err.message
          : "Failed to export the highlighted PDF.";
      showWorkspaceError("Export failed", message, {
        dedupeKey: "pdf-highlight-export",
      });
    } finally {
      setIsExporting(false);
    }
  };

  const handleCurrentPageChange = useCallback(
    (page: number) => {
      setCurrentPage((prev) => {
        if (prev === page) return prev;
        if (!isEditingPage) setPageInputValue(String(page));
        return page;
      });
    },
    [isEditingPage],
  );

  const goToPage = useCallback(
    (page: number) => {
      const clamped = Math.max(1, Math.min(numPages, page));
      scrollToPageRef.current?.(clamped);
    },
    [numPages],
  );

  const activeForwardPulse = useMemo(() => {
    if (
      !forwardSyncPulse ||
      forwardSyncPulse.rootFileId !== currentRootFileId
    ) {
      return null;
    }
    return forwardSyncPulse;
  }, [forwardSyncPulse, currentRootFileId]);

  useEffect(() => {
    if (!activeForwardPulse) return;
    goToPage(activeForwardPulse.page);
    const timer = window.setTimeout(() => setForwardSyncPulse(null), 4500);
    return () => window.clearTimeout(timer);
  }, [activeForwardPulse, goToPage, setForwardSyncPulse]);

  const handlePageInputCommit = useCallback(() => {
    setIsEditingPage(false);
    const parsed = parseInt(pageInputValue, 10);
    if (!Number.isNaN(parsed) && parsed >= 1 && parsed <= numPages) {
      goToPage(parsed);
    } else {
      setPageInputValue(String(currentPage));
    }
  }, [pageInputValue, numPages, currentPage, goToPage]);

  const handleLoadSuccess = useCallback(
    (pages: number) => {
      setNumPages(pages);
      if (currentRootFileId) {
        setCompiledPageCount(currentRootFileId, pages);
      }
      bumpPreviewPill();
    },
    [currentRootFileId, setCompiledPageCount, bumpPreviewPill],
  );

  const handleScaleChange = useCallback(
    (newScale: number) => {
      setFitMode((f) => (f === null ? f : null));
      setScale((s) => settleScale(s, newScale));
      bumpPreviewPill();
    },
    [bumpPreviewPill],
  );

  const handleFirstPageSize = useCallback((width: number, height: number) => {
    setFirstPageSize((prev) => settleSize(prev, width, height));
  }, []);

  const handleContainerResize = useCallback((width: number, height: number) => {
    setContainerSize((prev) => settleSize(prev, width, height));
  }, []);

  const handleCancelCapture = useCallback(() => setCaptureMode(false), []);

  /** Summarize the current page (default) or the whole document via local AI.
   *  User-triggered: cancellation-safe via a requestId guard, toasts on error. */
  const runSummarize = useCallback(
    async (scope: "page" | "document") => {
      if (!aiSummarize || !canUseAiAssist()) return;
      const data = getCurrentPdfBytes();
      if (!data) return;

      const id = ++summaryRequestRef.current;
      setSummaryScope(scope);
      setSummaryOpen(true);
      setPageSummary(null);
      setSummarizing(true);

      try {
        const { docId, pageSizes } = await getOrOpenDocument(data);
        const client = getMupdfClient();

        let text = "";
        if (scope === "page") {
          const pageIndex = Math.max(
            0,
            Math.min(currentPage - 1, pageSizes.length - 1),
          );
          const structured = await client.getPageText(docId, pageIndex);
          text = flattenPageText(structured);
        } else {
          const parts: string[] = [];
          let total = 0;
          for (let i = 0; i < pageSizes.length; i++) {
            if (total >= SUMMARY_TEXT_CAP) break;
            const structured = await client.getPageText(docId, i);
            if (id !== summaryRequestRef.current) return; // cancelled
            const pageText = flattenPageText(structured);
            if (!pageText) continue;
            parts.push(pageText);
            total += pageText.length + 1;
          }
          text = parts.join("\n\n");
        }

        text = text.slice(0, SUMMARY_TEXT_CAP).trim();
        if (id !== summaryRequestRef.current) return; // cancelled

        if (!text) {
          if (id === summaryRequestRef.current) {
            setSummarizing(false);
            showWorkspaceError(
              "Nothing to summarize",
              "No extractable text was found on the selected pages.",
              { dedupeKey: "pdf-summarize-empty" },
            );
            setSummaryOpen(false);
          }
          return;
        }

        const summary = await summarizeSection(text);
        if (id !== summaryRequestRef.current) return; // cancelled
        setPageSummary(summary);
      } catch (err) {
        if (id !== summaryRequestRef.current) return;
        log.error("PDF summarize failed", { error: String(err) });
        showWorkspaceError(
          "Summarize failed",
          err instanceof Error ? err.message : "Could not summarize the PDF.",
          { dedupeKey: "pdf-summarize" },
        );
        setSummaryOpen(false);
      } finally {
        if (id === summaryRequestRef.current) setSummarizing(false);
      }
    },
    [aiSummarize, currentPage],
  );

  const handleCompile = async (force = false) => {
    setPdfError(null);
    await runCompile({
      force,
      reason: force ? "manual" : "auto",
      // Why this build may not paginate like Overleaf. Typst has no such
      // report, and reusing a stale LaTeX one would misattribute it.
      afterSuccess: async ({ engine, report }) => {
        if (engine !== "latex") {
          setBuildReport(null);
          return;
        }
        if (report !== undefined) {
          setBuildReport(report);
          return;
        }
        const projectRoot = useDocumentStore.getState().projectRoot;
        setBuildReport(
          projectRoot ? await getLatexBuildReport(projectRoot) : null,
        );
      },
    });
  };

  // Keep a fresh reference so the debounced auto-compile timer always invokes
  // the latest handleCompile without re-arming the scheduler on every render.
  const handleCompileRef = useRef(handleCompile);
  handleCompileRef.current = handleCompile;

  // Auto-compile: debounce a recompile after the document is edited.
  const autoCompileScheduler = useRef<AutoCompileScheduler | null>(null);
  if (!autoCompileScheduler.current) {
    autoCompileScheduler.current = createAutoCompileScheduler(() =>
      handleCompileRef.current(),
    );
  }
  useEffect(() => {
    const syncAutoCompile = (generation: number) => {
      autoCompileScheduler.current?.sync({
        enabled: autoCompile,
        ready: initialized && !!projectRoot,
        generation,
      });
    };
    syncAutoCompile(useDocumentStore.getState().contentGeneration);
    return useDocumentStore.subscribe((state, prevState) => {
      if (state.contentGeneration !== prevState.contentGeneration) {
        syncAutoCompile(state.contentGeneration);
      }
    });
  }, [autoCompile, initialized, projectRoot]);
  useEffect(() => () => autoCompileScheduler.current?.dispose(), []);

  /** Caption the most recently captured region via a local vision model.
   *  User-triggered: cancellation-safe via captionRequestRef, toasts on error,
   *  never throws into render. Gated by aiVisionCaption && canUseAiAssist(). */
  const runCaption = useCallback(async () => {
    if (!aiVisionCaption || !canUseAiAssist()) return;
    const region = capturedRegion;
    if (!region) return;

    const id = ++captionRequestRef.current;
    setCaption(null);
    setCaptionCopied(false);
    setCaptioning(true);
    try {
      const result = await aiCaption(
        region.dataUrl,
        "Write a concise figure caption for this image.",
      );
      if (id !== captionRequestRef.current) return; // cancelled
      const trimmed = result.trim();
      if (!trimmed) {
        showWorkspaceError(
          "Caption failed",
          "No caption was produced for this region.",
          { dedupeKey: "pdf-caption-empty" },
        );
        return;
      }
      setCaption(trimmed);
    } catch (err) {
      if (id !== captionRequestRef.current) return;
      log.error("PDF caption failed", { error: String(err) });
      showWorkspaceError(
        "Caption failed",
        err instanceof Error ? err.message : "Could not caption the region.",
        { dedupeKey: "pdf-caption" },
      );
    } finally {
      if (id === captionRequestRef.current) setCaptioning(false);
    }
  }, [aiVisionCaption, capturedRegion]);

  const dismissCaption = useCallback(() => {
    captionRequestRef.current++;
    setCapturedRegion(null);
    setCaption(null);
    setCaptioning(false);
    setCaptionCopied(false);
  }, []);

  const handleCopyCaption = useCallback(async () => {
    if (!caption) return;
    try {
      await navigator.clipboard.writeText(caption);
      setCaptionCopied(true);
      setTimeout(() => setCaptionCopied(false), 2000);
    } catch (err) {
      log.error("Failed to copy caption", { error: String(err) });
    }
  }, [caption]);

  const handleCapture = async (result: CaptureResult) => {
    setCaptureMode(false);
    // Offer an AI caption for this region only when the vision feature is
    // enabled and usable; reset any prior caption callout state.
    if (aiVisionCaption && canUseAiAssist()) {
      captionRequestRef.current++;
      setCaption(null);
      setCaptioning(false);
      setCaptionCopied(false);
      setCapturedRegion({
        dataUrl: result.dataUrl,
        pageNumber: result.pageNumber,
      });
    }
    if (!projectRoot) return;

    const fileName = `capture-p${result.pageNumber}-${scratchSuffix()}.png`;
    const relativePath = `attachments/${fileName}`;

    try {
      const attachmentsDir = await join(projectRoot, "attachments");
      if (!(await exists(attachmentsDir))) {
        await mkdir(attachmentsDir, { recursive: true });
      }
      const fullPath = await join(projectRoot, relativePath);

      const base64 = result.dataUrl.split(",")[1];
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      await writeFile(fullPath, bytes);

      await useDocumentStore.getState().refreshFiles();

      useClaudeChatStore.getState().addPendingAttachment({
        label: `@${relativePath}`,
        filePath: relativePath,
        selectedText: `[Captured region from PDF page ${result.pageNumber}]`,
        imageDataUrl: result.dataUrl,
      });
    } catch (err) {
      log.error("Capture failed to save", { error: String(err) });
      showWorkspaceError(
        "Could not save screenshot",
        "The captured PDF region could not be saved. Please try again.",
        { dedupeKey: "pdf-capture-save" },
      );
    }
  };

  // Listen for global Capture & Ask shortcut (Cmd+X / Ctrl+X)
  useEffect(() => {
    const handleToggleCapture = () => {
      if (pdfData) setCaptureMode((prev) => !prev);
    };
    window.addEventListener("toggle-capture-mode", handleToggleCapture);
    return () =>
      window.removeEventListener("toggle-capture-mode", handleToggleCapture);
  }, [pdfData]);

  // Cmd/Ctrl+Shift+H highlights the current PDF text selection.
  useEffect(() => {
    if (!pdfSelection) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        (e.key === "H" || e.key === "h")
      ) {
        e.preventDefault();
        e.stopPropagation();
        highlightCurrentSelection();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pdfSelection, highlightCurrentSelection]);

  const renderContent = () => {
    const defaultErrorFile =
      activeFileRelativePath ||
      (activeFileType === "typst" ? "main.typ" : "main.tex");
    const typstErrorDiags = typstDiags.filter((d) => d.severity === "error");
    const parsedErrors =
      compileError && typstErrorDiags.length > 0
        ? typstErrorDiags.map((d) => ({
            message:
              d.message + (d.hints?.length ? ` (${d.hints.join("; ")})` : ""),
            file: d.file || defaultErrorFile,
            line: d.line ?? 1,
            column: d.column ?? 1,
          }))
        : compileError
          ? parseCompileErrors(compileError, defaultErrorFile).map((e) => ({
              message: e.message,
              file: e.file ?? defaultErrorFile,
              line: e.line ?? null,
              column: 1,
            }))
          : [];
    const errorStrings = parsedErrors.map((e) =>
      e.file && e.line ? `${e.file}:${e.line} — ${e.message}` : e.message,
    );

    const handleFixWithAi = () => {
      const prompt = buildCompileFixPrompt();
      if (prompt) useClaudeChatStore.getState().sendPrompt(prompt);
    };

    const handleExplainErrors = async () => {
      if (!canUseAiAssist() || errorStrings.length === 0) return;
      const id = ++explainRequestRef.current;
      setExplainingCompile(true);
      setCompileExplanation("");
      try {
        const explanation = await explainCompileErrorsStream(
          errorStrings,
          (fragment) => {
            if (id !== explainRequestRef.current) return; // cancelled
            setCompileExplanation((prev) => (prev ?? "") + fragment);
          },
        );
        if (id !== explainRequestRef.current) return; // cancelled
        setCompileExplanation(explanation);
      } catch (err) {
        showWorkspaceError(
          "Explain failed",
          err instanceof Error
            ? err.message
            : "Could not explain compile errors.",
          { dedupeKey: "pdf-explain-compile" },
        );
      } finally {
        setExplainingCompile(false);
      }
    };

    const handleCopyErrors = async () => {
      if (!compileError) return;
      try {
        await navigator.clipboard.writeText(compileError);
        setCopiedError(true);
        setTimeout(() => setCopiedError(false), 2000);
      } catch (err) {
        log.error("Failed to copy errors", { error: String(err) });
      }
    };

    if (compileError && !pdfData) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center bg-muted/30 p-6">
          <div className="w-full max-w-lg">
            <div className="mb-4 flex items-center gap-2 text-destructive-text">
              <AlertCircleIcon className="size-5" />
              <h2 className="font-semibold text-base">Compilation Failed</h2>
              <span className="ml-auto rounded-full bg-destructive/15 px-2 py-0.5 font-medium text-xs">
                {parsedErrors.length}{" "}
                {parsedErrors.length === 1 ? "error" : "errors"}
              </span>
            </div>
            <div className="rounded-lg border border-destructive/20 bg-background">
              <div className="max-h-60 divide-y divide-border overflow-y-auto">
                {parsedErrors.map((error, i) => {
                  const location =
                    error.file && error.line
                      ? `${error.file}:${error.line}`
                      : (error.file ??
                        (error.line ? `line ${error.line}` : null));
                  return (
                    <button
                      key={`${error.file ?? ""}_${error.line ?? ""}_${i}`}
                      type="button"
                      onClick={() =>
                        jumpToFileLine(error.file, error.line, error.column)
                      }
                      className="flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/50"
                    >
                      <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0 text-destructive-text" />
                      <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
                        <span className="text-foreground text-sm">
                          {error.message}
                        </span>
                        {location && (
                          <span className="shrink-0 font-mono text-muted-foreground text-xs">
                            {location}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
            {compileExplanation && (
              <div className="mt-3 rounded-lg border border-border bg-muted/30 p-3 text-foreground text-sm">
                <div className="mb-1 flex items-center gap-1.5 font-medium text-muted-foreground text-xs uppercase tracking-wide">
                  <SparklesIcon className="size-3.5" />
                  AI explanation
                </div>
                <div className="whitespace-pre-wrap">{compileExplanation}</div>
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {(aiCompileAssist || isNative) && canUseAiAssist() && (
                <Button
                  variant="default"
                  size="sm"
                  className="gap-1.5"
                  onClick={handleFixWithAi}
                >
                  <SparklesIcon className="size-3.5" />
                  Fix with AI
                </Button>
              )}
              {(aiCompileAssist || isNative) && canUseAiAssist() && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5"
                  disabled={explainingCompile}
                  onClick={() => void handleExplainErrors()}
                >
                  {explainingCompile ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <SparklesIcon className="size-3.5" />
                  )}
                  {isNative ? "Explain (local)" : "Explain with AI"}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={() => handleCompile(true)}
              >
                <RefreshCwIcon className="size-3.5" />
                Retry
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                title="Copy errors to clipboard"
                aria-label={
                  copiedError
                    ? "Copied errors to clipboard"
                    : "Copy errors to clipboard"
                }
                onClick={handleCopyErrors}
              >
                {copiedError ? (
                  <CheckIcon className="size-3.5 text-primary" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
                {copiedError ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    if (!pdfData) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center bg-muted/30 p-8">
          <FileTextIcon className="mb-4 size-16 text-muted-foreground" />
          <h2 className="mb-2 font-medium text-lg text-muted-foreground">
            PDF Preview
          </h2>
          <p className="mb-4 text-center text-muted-foreground text-sm">
            Press Cmd+Enter to compile your document
          </p>
          {isTexActive && (
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() => handleCompile(true)}
            >
              <RefreshCwIcon className="size-3.5" />
              Compile
            </Button>
          )}
        </div>
      );
    }
    if (pdfError) {
      return (
        <div
          role="alert"
          className="flex flex-1 flex-col items-center justify-center bg-muted/30 p-8"
        >
          <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-lg border border-border bg-card p-6 text-center text-card-foreground shadow-sm">
            <AlertCircleIcon className="size-10 text-destructive-text" />
            <div className="space-y-1">
              <h2 className="font-semibold text-base text-foreground">
                PDF Load Error
              </h2>
              <p className="text-muted-foreground text-xs leading-relaxed">
                We couldn&apos;t display the compiled PDF. You can retry
                compiling or dismiss this message to keep working.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                className="gap-1.5"
                onClick={() => {
                  setPdfError(null);
                  void handleCompile(true);
                }}
              >
                <RefreshCwIcon className="size-3.5" />
                Retry compile
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPdfError(null)}
              >
                Dismiss
              </Button>
            </div>
            <ErrorTechnicalDetails
              error={pdfError}
              scope="pdf-load"
              compact
              className="border-border/60 border-t pt-3 text-left"
            />
          </div>
        </div>
      );
    }

    // Keep-alive rendering: one PdfViewer per root file, toggle via CSS.
    // Use visibility:hidden + absolute positioning instead of display:none
    // so that the browser preserves scrollTop on the overflow container.
    return (
      <div className="relative flex min-h-0 flex-1">
        {compileError && pdfData && (
          <div
            data-testid="stale-pdf-compile-error-overlay"
            className="pointer-events-auto absolute top-3 right-3 left-3 z-30 mx-auto max-w-xl rounded-lg border border-destructive/40 bg-background/95 p-3 shadow-lg backdrop-blur transition-all supports-[backdrop-filter]:bg-background/85"
          >
            <div className="flex items-center gap-2 text-destructive-text">
              <AlertCircleIcon className="size-4 shrink-0" />
              <span className="font-semibold text-xs tracking-tight">
                Compilation Failed (Showing Previous PDF)
              </span>
              <span className="ml-auto rounded-full bg-destructive/15 px-2 py-0.5 font-medium text-[11px] text-destructive-text">
                {parsedErrors.length}{" "}
                {parsedErrors.length === 1 ? "error" : "errors"}
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={() => setShowStaleErrorDetails((prev) => !prev)}
                aria-expanded={showStaleErrorDetails}
                aria-label={
                  showStaleErrorDetails
                    ? "Collapse error details"
                    : "Expand error details"
                }
                title={
                  showStaleErrorDetails
                    ? "Collapse error details"
                    : "Expand error details"
                }
              >
                {showStaleErrorDetails ? (
                  <ChevronUpIcon className="size-3.5" />
                ) : (
                  <ChevronDownIcon className="size-3.5" />
                )}
              </Button>
            </div>

            <div className="mt-1 line-clamp-1 text-foreground/90 text-xs">
              {parsedErrors[0]?.message ?? "Unknown compilation error"}
            </div>

            {showStaleErrorDetails && (
              <div className="mt-2.5 space-y-2">
                <div className="max-h-40 divide-y divide-border overflow-y-auto rounded border border-destructive/20 bg-muted/20 text-xs">
                  {parsedErrors.map((error, i) => {
                    const location =
                      error.file && error.line
                        ? `${error.file}:${error.line}`
                        : (error.file ??
                          (error.line ? `line ${error.line}` : null));
                    return (
                      <button
                        key={`${error.file ?? ""}_${error.line ?? ""}_${i}`}
                        type="button"
                        onClick={() =>
                          jumpToFileLine(error.file, error.line, error.column)
                        }
                        className="flex w-full cursor-pointer items-start gap-2 p-2 text-left transition-colors hover:bg-muted/50"
                      >
                        <AlertCircleIcon className="mt-0.5 size-3 shrink-0 text-destructive-text" />
                        <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
                          <span className="font-mono text-[11px] text-foreground">
                            {error.message}
                          </span>
                          {location && (
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                              {location}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {compileExplanation && (
                  <div className="rounded border border-border bg-muted/30 p-2 text-xs">
                    <div className="mb-1 flex items-center gap-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wider">
                      <SparklesIcon className="size-3" />
                      AI Explanation
                    </div>
                    <div className="whitespace-pre-wrap text-[11px]">
                      {compileExplanation}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-border/50 border-t pt-1">
              {(aiCompileAssist || isNative) && canUseAiAssist() && (
                <Button
                  variant="default"
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  onClick={handleFixWithAi}
                >
                  <SparklesIcon className="size-3" />
                  Fix with AI
                </Button>
              )}
              {(aiCompileAssist || isNative) && canUseAiAssist() && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={explainingCompile}
                  onClick={() => void handleExplainErrors()}
                >
                  {explainingCompile ? (
                    <Loader2Icon className="size-3 animate-spin" />
                  ) : (
                    <SparklesIcon className="size-3" />
                  )}
                  {isNative ? "Explain" : "Explain AI"}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={() => handleCompile(true)}
              >
                <RefreshCwIcon className="size-3" />
                Retry
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                title="Copy errors to clipboard"
                aria-label={
                  copiedError
                    ? "Copied errors to clipboard"
                    : "Copy errors to clipboard"
                }
                onClick={handleCopyErrors}
              >
                {copiedError ? (
                  <CheckIcon className="size-3 text-primary" />
                ) : (
                  <CopyIcon className="size-3" />
                )}
                {copiedError ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
        )}
        {aliveOrder.map((rootId) => {
          const data = getPdfBytes(rootId);
          if (!data) return null;
          const isActive = rootId === currentRootFileId;
          return (
            <ErrorBoundary
              key={rootId}
              resetKeys={[rootId, pdfRevision]}
              onError={(error, info) => {
                log.error("PDF viewer crashed", {
                  rootId,
                  message:
                    error instanceof Error ? error.message : String(error),
                  stack: error instanceof Error ? error.stack : undefined,
                  componentStack: info.componentStack ?? undefined,
                });
              }}
              fallbackRender={({ error, resetErrorBoundary }) => (
                <div
                  role="alert"
                  className={
                    isActive
                      ? "absolute inset-0 flex flex-col items-center justify-center bg-muted/30 p-8"
                      : "pointer-events-none invisible absolute inset-0 flex flex-col items-center justify-center bg-muted/30 p-8"
                  }
                >
                  <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-lg border border-border bg-card p-6 text-center text-card-foreground shadow-sm">
                    <AlertCircleIcon className="size-10 text-destructive-text" />
                    <div className="space-y-1">
                      <h2 className="font-semibold text-base text-foreground">
                        PDF viewer ran into a problem
                      </h2>
                      <p className="text-muted-foreground text-xs leading-relaxed">
                        The PDF viewer crashed while rendering this document.
                        Try recompiling to recover.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="gap-1.5"
                      onClick={() => {
                        resetErrorBoundary();
                        void handleCompile(true);
                      }}
                    >
                      <RefreshCwIcon className="size-3.5" />
                      Recompile
                    </Button>
                    <ErrorTechnicalDetails
                      error={error}
                      scope={`pdf-viewer:${rootId}`}
                      compact
                      className="border-border/60 border-t pt-3 text-left"
                    />
                  </div>
                </div>
              )}
            >
              <div
                className={
                  isActive
                    ? "absolute inset-0 flex flex-col"
                    : "pointer-events-none invisible absolute inset-0 flex flex-col"
                }
              >
                <PdfViewer
                  data={data}
                  scale={scale}
                  rootFileId={rootId}
                  isActive={isActive}
                  darkMode={pdfDarkMode}
                  onError={isActive ? setPdfError : undefined}
                  onLoadSuccess={isActive ? handleLoadSuccess : undefined}
                  onScaleChange={isActive ? handleScaleChange : undefined}
                  onViewerActivity={isActive ? bumpPreviewPill : undefined}
                  onTextClick={isActive ? handleTextClick : undefined}
                  onSynctexClick={isActive ? handleSynctexClick : undefined}
                  forwardPulse={
                    isActive && activeForwardPulse
                      ? {
                          page: activeForwardPulse.page,
                          x: activeForwardPulse.x,
                          y: activeForwardPulse.y,
                          width: activeForwardPulse.width,
                          height: activeForwardPulse.height,
                        }
                      : null
                  }
                  onTextSelect={isActive ? handleTextSelect : undefined}
                  selectionForOverlay={isActive ? pdfSelection : null}
                  onFirstPageSize={isActive ? handleFirstPageSize : undefined}
                  onContainerResize={
                    isActive ? handleContainerResize : undefined
                  }
                  onCurrentPageChange={
                    isActive ? handleCurrentPageChange : undefined
                  }
                  scrollToPageRef={isActive ? scrollToPageRef : undefined}
                  captureMode={isActive ? captureMode : false}
                  onCapture={isActive ? handleCapture : undefined}
                  onCancelCapture={isActive ? handleCancelCapture : undefined}
                />
              </div>
            </ErrorBoundary>
          );
        })}
      </div>
    );
  };

  return (
    <div
      ref={previewContainerRef}
      className="@container/pv relative flex h-full flex-col bg-muted/50"
    >
      <div className="flex h-[calc(var(--workspace-topbar-height)+var(--titlebar-height))] min-w-0 shrink-0 items-center border-border border-b bg-background">
        <div className="flex min-w-0 flex-1 flex-nowrap items-center @[30rem]/pv:gap-1.5 gap-1 overflow-hidden px-2">
          <ToolbarGroup className={cn("shrink-0", PDF_TOOLBAR_GROUP)}>
            <CompilerSelect />
          </ToolbarGroup>
          {currentCompileRoot && (
            <ToolbarGroup
              className={cn(
                "min-w-0 @[30rem]/pv:max-w-[9rem] @[45rem]/pv:max-w-[15rem] max-w-[6.5rem] shrink overflow-hidden",
                PDF_TOOLBAR_GROUP,
              )}
            >
              <div className="flex min-w-0 items-center gap-1.5 px-1">
                <span
                  className={cn(
                    "@[60rem]/pv:flex hidden shrink-0 items-center gap-1 px-1 font-medium uppercase tracking-wide",
                    PDF_TOOLBAR_HINT,
                  )}
                >
                  <TargetIcon className="size-3" />
                  Preview
                </span>
                {compileRoots.length > 1 ? (
                  <Select
                    value={
                      previewTargetPinned
                        ? currentRootFileId
                        : FOLLOW_EDITOR_COMPILE_ROOT
                    }
                    onValueChange={(rootId) => {
                      if (!projectRoot) return;
                      if (rootId === FOLLOW_EDITOR_COMPILE_ROOT) {
                        clearCompileRootPreference(projectRoot);
                        const editorRoot = resolveTexRoot(
                          activeFileId,
                          useDocumentStore.getState().files,
                        );
                        useDocumentStore.getState().setPreviewRoot(editorRoot);
                        return;
                      }
                      setCompileRootPreference(projectRoot, rootId);
                      useDocumentStore.getState().setPreviewRoot(rootId);
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="Compile and preview target"
                      className="h-8! w-auto min-w-0 @[30rem]/pv:max-w-[10rem] @[42rem]/pv:max-w-[15rem] max-w-[6rem] border-0 bg-muted/40 px-2 shadow-none hover:bg-accent"
                      title="Compile / preview target"
                    >
                      <SelectValue asChild>
                        {previewTargetPinned && currentCompileRoot ? (
                          <CompilePreviewTargetTrigger
                            root={currentCompileRoot}
                            hasError={currentCompileRootHasError}
                          />
                        ) : (
                          <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
                            <CompileRootIcon kind="main" />
                            <div className="min-w-0 flex-1 truncate text-sm leading-none">
                              <span className="font-medium text-foreground">
                                Follow editor
                              </span>
                              {currentCompileRoot && (
                                <span className={PDF_TOOLBAR_MUTED}>
                                  {" "}
                                  · {currentCompileRoot.label}
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent
                      position="popper"
                      align="start"
                      className="min-w-[var(--radix-select-trigger-width)] max-w-[24rem]"
                    >
                      <SelectGroup>
                        <SelectLabel>Compile &amp; preview target</SelectLabel>
                        <SelectItem
                          value={FOLLOW_EDITOR_COMPILE_ROOT}
                          className="py-2"
                        >
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="font-medium text-sm">
                              Follow active editor
                            </span>
                            <span className={cn("text-xs", PDF_TOOLBAR_MUTED)}>
                              Preview updates when you switch .tex files
                            </span>
                          </div>
                        </SelectItem>
                        {compileRoots.map((root) => {
                          const hasError = Boolean(
                            compileErrorCache.get(root.rootId),
                          );
                          return (
                            <SelectItem
                              key={root.rootId}
                              value={root.rootId}
                              className="py-2"
                            >
                              <CompilePreviewTargetItem
                                root={root}
                                hasError={hasError}
                              />
                            </SelectItem>
                          );
                        })}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                ) : (
                  <div
                    className="flex h-7 min-w-0 items-center px-1"
                    title="Compile / preview target"
                  >
                    <CompilePreviewTargetTrigger
                      root={currentCompileRoot}
                      hasError={currentCompileRootHasError}
                    />
                  </div>
                )}
              </div>
            </ToolbarGroup>
          )}
          <ToolbarGroup className={cn("shrink-0", PDF_TOOLBAR_GROUP)}>
            <Button
              variant={autoCompile ? "default" : "ghost"}
              size="sm"
              className="h-7 gap-1 @[30rem]/pv:px-2 px-1.5 text-xs"
              onClick={() => setAutoCompile(!autoCompile)}
              aria-pressed={autoCompile}
              aria-label={
                autoCompile
                  ? "Auto-compile on (recompiles after edits)"
                  : "Auto-compile off"
              }
              title={
                autoCompile
                  ? "Auto-compile on (recompiles after edits)"
                  : "Auto-compile off"
              }
            >
              <ZapIcon className="size-3.5" />
              <span className="@[30rem]/pv:inline hidden">Auto</span>
            </Button>
          </ToolbarGroup>
          {(() => {
            // One stable compile control that reflects state in place instead
            // of swapping four separate blocks in and out (which shifted the
            // toolbar layout). Hidden only when idle with nothing to compile.
            const busy = isSaving || isCompiling;
            const hasError = !busy && !!compileError;
            if (!busy && !hasError && !isTexActive) return null;
            const label = isSaving
              ? "Saving…"
              : isCompiling
                ? "Compiling…"
                : hasError
                  ? "Retry"
                  : pdfData
                    ? "Recompile"
                    : "Compile";
            return (
              <Button
                variant="ghost"
                size="sm"
                className={cn(
                  "h-7 shrink-0 gap-1 @[34rem]/pv:px-2 px-1.5 text-xs",
                  hasError &&
                    "text-destructive-text hover:text-destructive-text",
                )}
                onClick={() => handleCompile(true)}
                disabled={busy || !isTexActive}
                aria-label={label}
                title={
                  busy
                    ? label
                    : hasError
                      ? "Retry compile"
                      : `${label} (${COMPILE_HINT})`
                }
              >
                {busy ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCwIcon className="size-3.5" />
                )}
                <span className="@[34rem]/pv:inline hidden">{label}</span>
              </Button>
            );
          })()}

          <div
            className="mx-0.5 @[42rem]/pv:block hidden h-5 w-px shrink-0 bg-border/60"
            aria-hidden
          />

          <div className="ml-auto flex shrink-0 items-center @[30rem]/pv:gap-1.5 gap-1">
            {pdfData && (
              <>
                <span
                  className={cn(
                    "@[56rem]/pv:inline hidden shrink-0",
                    PDF_TOOLBAR_HINT,
                  )}
                  title={`${SYNCTEX_HINT} or double-click PDF → source · ${IS_MAC ? "⌘⇧J" : "Ctrl+Shift+J"} source → PDF`}
                >
                  {SYNCTEX_HINT} → source · {IS_MAC ? "⌘⇧J" : "Ctrl+Shift+J"} →
                  PDF
                </span>

                {!isCompactToolbar && (
                  <>
                    <Button
                      variant={pdfDarkMode ? "default" : "ghost"}
                      size="icon"
                      className="size-7 shrink-0"
                      onClick={() => setPdfDarkMode(!pdfDarkMode)}
                      aria-pressed={pdfDarkMode}
                      aria-label={
                        pdfDarkMode
                          ? "Turn off PDF dark mode"
                          : "Turn on PDF dark mode"
                      }
                      title={
                        pdfDarkMode
                          ? "PDF dark mode on (invert page colors)"
                          : "PDF dark mode off"
                      }
                    >
                      <MoonIcon className="size-3.5" />
                    </Button>

                    {/* Highlighter color picker */}
                    <Popover>
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="relative size-7 shrink-0"
                          aria-label="Highlight color"
                          title="Highlight color (select text, then choose Highlight)"
                        >
                          <HighlighterIcon
                            className="size-3.5"
                            style={{
                              color: getHighlightColor(activeColorId).css,
                            }}
                          />
                          {highlightCount > 0 && (
                            <span className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 font-medium text-[9px] text-primary-foreground tabular-nums">
                              {highlightCount}
                            </span>
                          )}
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-48 p-2">
                        <div className="mb-1.5 px-1 font-medium text-muted-foreground text-xs">
                          Highlight color
                        </div>
                        <div className="flex items-center gap-1.5 px-1">
                          {HIGHLIGHT_COLORS.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => setActiveColor(c.id)}
                              className={cn(
                                "size-7 rounded-full border transition-transform hover:scale-110",
                                activeColorId === c.id
                                  ? "border-foreground ring-2 ring-ring/40"
                                  : "border-border",
                              )}
                              style={{ backgroundColor: c.css }}
                              title={c.label}
                              aria-label={c.label}
                              aria-pressed={activeColorId === c.id}
                            />
                          ))}
                        </div>
                        <p className="mt-2 px-1 text-[11px] text-muted-foreground leading-snug">
                          Select text, then click{" "}
                          <span className="font-medium">Highlight</span> or
                          press{" "}
                          <span className="font-medium">
                            {IS_MAC ? "⇧⌘H" : "Ctrl+Shift+H"}
                          </span>
                          . Add notes per highlight; Export saves them into the
                          PDF.
                        </p>
                        {highlightCount > 0 && currentRootFileId && (
                          <button
                            type="button"
                            onClick={() => clearHighlights(currentRootFileId)}
                            className="mt-2 flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-destructive-text text-xs transition-colors hover:bg-destructive/10"
                          >
                            <Trash2Icon className="size-3.5" />
                            Clear {highlightCount}{" "}
                            {highlightCount === 1 ? "highlight" : "highlights"}
                          </button>
                        )}
                      </PopoverContent>
                    </Popover>
                  </>
                )}

                {/* Capture mode */}
                <Button
                  variant={captureMode ? "default" : "secondary"}
                  size="sm"
                  className={`h-7 shrink-0 gap-1.5 @[28rem]/pv:px-2.5 px-1.5 text-xs ${
                    captureMode
                      ? "ring-2 ring-primary/30"
                      : "bg-foreground text-background hover:bg-foreground/90"
                  }`}
                  onClick={() => setCaptureMode(!captureMode)}
                  aria-label={`Capture & Ask (${CAPTURE_HINT})`}
                  title={`Capture & Ask (${CAPTURE_HINT})`}
                >
                  <CrosshairIcon className="size-3.5 shrink-0" />
                  <span className="@[28rem]/pv:inline hidden">
                    Capture & Ask
                  </span>
                  <kbd className="pointer-events-none ml-0.5 @[46rem]/pv:inline hidden rounded border border-background/30 bg-background/20 px-1 py-0.5 font-medium text-[10px] text-background leading-none">
                    {CAPTURE_HINT}
                  </kbd>
                </Button>

                {/* Export */}
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0"
                  onClick={handleExport}
                  disabled={isExporting}
                  aria-label={
                    highlightCount > 0
                      ? `Export PDF with ${highlightCount} ${
                          highlightCount === 1 ? "highlight" : "highlights"
                        }`
                      : "Export PDF"
                  }
                  title={
                    highlightCount > 0
                      ? `Export PDF with ${highlightCount} ${
                          highlightCount === 1 ? "highlight" : "highlights"
                        }`
                      : "Export PDF"
                  }
                >
                  {isExporting ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <DownloadIcon className="size-3.5" />
                  )}
                </Button>

                {/* AI summarize (page / document) */}
                {aiSummarize && canUseAiAssist() && (
                  <Popover
                    open={summaryOpen}
                    onOpenChange={(open) => {
                      setSummaryOpen(open);
                      if (!open) {
                        // Cancel any in-flight summarize and clear pending state.
                        summaryRequestRef.current++;
                        setSummarizing(false);
                      }
                    }}
                  >
                    {isCompactToolbar ? (
                      <PopoverAnchor asChild>
                        <span className="sr-only" aria-hidden />
                      </PopoverAnchor>
                    ) : (
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 shrink-0 gap-1.5 @[50rem]/pv:px-2.5 px-2 text-xs"
                          onClick={() => {
                            // Default to summarizing the current page on open.
                            if (!summaryOpen) void runSummarize("page");
                          }}
                          title="Summarize page or document with AI"
                          aria-label="Summarize page or document with AI"
                        >
                          {summarizing ? (
                            <Loader2Icon className="size-3.5 animate-spin" />
                          ) : (
                            <SparklesIcon className="size-3.5" />
                          )}
                          <span className="@[50rem]/pv:inline hidden">
                            Summarize
                          </span>
                        </Button>
                      </PopoverTrigger>
                    )}
                    <PopoverContent align="end" className="w-80 p-3">
                      <div className="mb-2 flex items-center gap-1.5 font-medium text-muted-foreground text-xs uppercase tracking-wide">
                        <SparklesIcon className="size-3.5" />
                        AI summary
                      </div>
                      <div className="mb-2 flex items-center gap-1.5">
                        <Button
                          variant={
                            summaryScope === "page" ? "default" : "outline"
                          }
                          size="sm"
                          className="h-7 flex-1 text-xs"
                          disabled={summarizing}
                          onClick={() => void runSummarize("page")}
                        >
                          This page
                        </Button>
                        <Button
                          variant={
                            summaryScope === "document" ? "default" : "outline"
                          }
                          size="sm"
                          className="h-7 flex-1 text-xs"
                          disabled={summarizing}
                          onClick={() => void runSummarize("document")}
                        >
                          Whole document
                        </Button>
                      </div>
                      <div className="max-h-72 overflow-y-auto rounded-md border border-border bg-muted/30 p-2.5 text-foreground text-sm">
                        {summarizing ? (
                          <div className="flex items-center gap-2 text-muted-foreground">
                            <Loader2Icon className="size-3.5 animate-spin" />
                            Summarizing
                            {summaryScope === "document"
                              ? " document…"
                              : " page…"}
                          </div>
                        ) : pageSummary ? (
                          <div className="whitespace-pre-wrap">
                            {pageSummary}
                          </div>
                        ) : (
                          <div className="text-muted-foreground">
                            No summary yet.
                          </div>
                        )}
                      </div>
                    </PopoverContent>
                  </Popover>
                )}
              </>
            )}

            <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
              {isCompactToolbar ? (
                <PopoverAnchor asChild>
                  <span className="sr-only" aria-hidden />
                </PopoverAnchor>
              ) : (
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0"
                    title="History"
                    aria-label="History"
                  >
                    <HistoryIcon className="size-3.5" />
                  </Button>
                </PopoverTrigger>
              )}
              <PopoverContent align="end" className="w-96">
                <HistoryPanel maxHeight="max-h-[32rem]" />
              </PopoverContent>
            </Popover>

            {isCompactToolbar && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0"
                    title="More options"
                    aria-label="More preview actions"
                  >
                    <MoreVerticalIcon className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-52"
                  onCloseAutoFocus={(e) => {
                    if (pendingPopoverOpenRef.current) {
                      e.preventDefault();
                      pendingPopoverOpenRef.current = false;
                    }
                  }}
                >
                  {pdfData && (
                    <>
                      <DropdownMenuItem
                        aria-label={
                          pdfDarkMode
                            ? "Turn off PDF dark mode"
                            : "Turn on PDF dark mode"
                        }
                        aria-pressed={pdfDarkMode}
                        onSelect={() => setPdfDarkMode(!pdfDarkMode)}
                      >
                        <MoonIcon className="size-3.5" />
                        <span className="flex-1">PDF dark mode</span>
                        {pdfDarkMode && <CheckIcon className="size-3.5" />}
                      </DropdownMenuItem>

                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger aria-label="Highlight color">
                          <HighlighterIcon
                            className="size-3.5"
                            style={{
                              color: getHighlightColor(activeColorId).css,
                            }}
                          />
                          <span className="flex-1">Highlight color</span>
                          {highlightCount > 0 && (
                            <span className="rounded-full bg-primary px-1.5 py-0.5 font-medium text-[10px] text-primary-foreground tabular-nums leading-none">
                              {highlightCount}
                            </span>
                          )}
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="w-44">
                          {HIGHLIGHT_COLORS.map((c) => (
                            <DropdownMenuItem
                              key={c.id}
                              aria-label={c.label}
                              aria-pressed={activeColorId === c.id}
                              onSelect={() => setActiveColor(c.id)}
                            >
                              <span
                                className="size-3.5 shrink-0 rounded-full border border-border"
                                style={{ backgroundColor: c.css }}
                                aria-hidden
                              />
                              <span className="flex-1">{c.label}</span>
                              {activeColorId === c.id && (
                                <CheckIcon className="size-3.5" />
                              )}
                            </DropdownMenuItem>
                          ))}
                          {highlightCount > 0 && currentRootFileId && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                onSelect={() =>
                                  clearHighlights(currentRootFileId)
                                }
                              >
                                <Trash2Icon className="size-3.5" />
                                Clear {highlightCount}{" "}
                                {highlightCount === 1
                                  ? "highlight"
                                  : "highlights"}
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>

                      {aiSummarize && canUseAiAssist() && (
                        <DropdownMenuItem
                          aria-label="Summarize page or document with AI"
                          onSelect={() => {
                            pendingPopoverOpenRef.current = true;
                            if (!summaryOpen) {
                              void runSummarize("page");
                            } else {
                              setSummaryOpen(true);
                            }
                          }}
                        >
                          {summarizing ? (
                            <Loader2Icon className="size-3.5 animate-spin" />
                          ) : (
                            <SparklesIcon className="size-3.5" />
                          )}
                          <span>Summarize with AI</span>
                        </DropdownMenuItem>
                      )}

                      <DropdownMenuSeparator />
                    </>
                  )}
                  <DropdownMenuItem
                    aria-label="History"
                    onSelect={() => {
                      pendingPopoverOpenRef.current = true;
                      setHistoryOpen(true);
                    }}
                  >
                    <HistoryIcon className="size-3.5" />
                    <span>History</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
        <div
          data-tauri-drag-region
          className="min-w-8 shrink-0 self-stretch"
          aria-hidden
        />
      </div>
      {renderContent()}
      {/* Page + zoom floating pill */}
      {pdfData && !captureMode && !showCapturedRegionCallout && (
        <>
          <div
            data-testid="preview-pill-hover-zone"
            aria-hidden
            className={cn(
              "absolute inset-x-0 bottom-0 z-10 h-16",
              previewPillVisible
                ? "pointer-events-none"
                : "pointer-events-auto",
            )}
            onMouseEnter={bumpPreviewPill}
            onMouseMove={bumpPreviewPill}
          />
          <div className="pointer-events-none absolute inset-x-0 bottom-6 z-20 flex justify-center focus-within:pointer-events-auto">
            <div
              data-testid="preview-floating-pill"
              data-visible={previewPillVisible ? "true" : "false"}
              className={cn(
                "flex items-center gap-1.5 rounded-full border border-border/60 bg-background/90 py-1.5 pr-2 pl-1.5 shadow-lg backdrop-blur-sm transition-opacity duration-500 ease-in-out focus-within:pointer-events-auto focus-within:opacity-100",
                previewPillVisible
                  ? "pointer-events-auto opacity-100"
                  : "opacity-0",
              )}
              onMouseEnter={() => {
                setIsPillHovered(true);
                bumpPreviewPill();
              }}
              onMouseMove={() => {
                if (!isPillHovered) setIsPillHovered(true);
              }}
              onMouseLeave={() => {
                setIsPillHovered(false);
              }}
              onFocusCapture={() => {
                setIsPillFocused(true);
                bumpPreviewPill();
              }}
              onBlurCapture={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setIsPillFocused(false);
                }
              }}
            >
              <Button
                variant="ghost"
                size="icon"
                className="size-9 shrink-0 rounded-full"
                onClick={() => {
                  goToPage(currentPage - 1);
                  bumpPreviewPill();
                }}
                disabled={currentPage <= 1}
                title="Previous page"
                aria-label="Previous page"
              >
                <ChevronUpIcon className="size-4" />
              </Button>
              <div className="flex shrink-0 items-center gap-1 px-1 text-sm tabular-nums">
                {isEditingPage ? (
                  <input
                    ref={pageInputRef}
                    type="text"
                    inputMode="numeric"
                    aria-label="Page number"
                    className="h-8 w-10 rounded-full border border-border bg-background text-center text-foreground text-sm outline-none focus:ring-1 focus:ring-ring"
                    value={pageInputValue}
                    onChange={(e) => setPageInputValue(e.target.value)}
                    onBlur={handlePageInputCommit}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handlePageInputCommit();
                      if (e.key === "Escape") {
                        setIsEditingPage(false);
                        setPageInputValue(String(currentPage));
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="flex h-8 min-w-8 items-center justify-center rounded-full px-2 text-foreground hover:bg-muted"
                    onClick={() => {
                      setIsEditingPage(true);
                      setPageInputValue(String(currentPage));
                      bumpPreviewPill();
                    }}
                    title="Click to jump to page"
                    aria-label="Jump to page"
                  >
                    {currentPage}
                  </button>
                )}
                <span className={PDF_TOOLBAR_MUTED}>/</span>
                <span
                  className={cn(
                    "flex h-8 min-w-8 items-center justify-center",
                    PDF_TOOLBAR_MUTED,
                  )}
                >
                  {numPages}
                </span>
                <PaginationFidelityBadge
                  report={buildReport}
                  onOpenChange={setFidelityPopoverOpen}
                />
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="size-9 shrink-0 rounded-full"
                onClick={() => {
                  goToPage(currentPage + 1);
                  bumpPreviewPill();
                }}
                disabled={currentPage >= numPages}
                title="Next page"
                aria-label="Next page"
              >
                <ChevronDownIcon className="size-4" />
              </Button>

              <div
                className="mx-1 h-7 w-px shrink-0 bg-border/60"
                aria-hidden
              />

              <Button
                variant="ghost"
                size="icon"
                className="size-9 shrink-0 rounded-full"
                onClick={zoomOut}
                disabled={scale <= 0.25}
                title="Zoom out"
                aria-label="Zoom out"
              >
                <MinusIcon className="size-4" />
              </Button>
              <Select
                open={zoomSelectOpen}
                onOpenChange={setZoomSelectOpen}
                value={zoomSelectValue(fitMode, scale)}
                onValueChange={(v) => {
                  if (v === "fit-width" || v === "fit-height") {
                    setFitMode(v);
                  } else {
                    setFitMode(null);
                    setScale(Number(v));
                  }
                  bumpPreviewPill();
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Zoom level"
                  className="h-9! w-[6.25rem] shrink-0 rounded-full border-0 bg-transparent text-sm shadow-none hover:bg-accent"
                >
                  <SelectValue>
                    {fitMode === "fit-width"
                      ? "Fit width"
                      : fitMode === "fit-height"
                        ? "Fit height"
                        : `${Math.round(scale * 100)}%`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent position="popper" align="center">
                  <SelectItem value="fit-width">Fit to width</SelectItem>
                  <SelectItem value="fit-height">Fit to height</SelectItem>
                  <SelectSeparator />
                  {ZOOM_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="ghost"
                size="icon"
                className="size-9 shrink-0 rounded-full"
                onClick={zoomIn}
                disabled={scale >= 4}
                title="Zoom in"
                aria-label="Zoom in"
              >
                <PlusIcon className="size-4" />
              </Button>
            </div>
          </div>
        </>
      )}
      {/* PDF selection toolbar */}
      {pdfToolbarPosition && pdfSelection && (
        <SelectionToolbar
          position={pdfToolbarPosition}
          contextLabel={pdfContextLabel}
          actions={pdfToolbarActions}
          autoFocusPrompt={false}
          onSendPrompt={handlePdfToolbarSendPrompt}
          onAction={handlePdfToolbarAction}
          onDismiss={handlePdfToolbarDismiss}
        />
      )}
      {/* Capture mode floating banner */}
      {captureMode && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
          <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-border bg-background/95 px-3 py-2 shadow-lg backdrop-blur-sm">
            <CrosshairIcon className="size-3.5 text-primary" />
            <span className="text-foreground text-xs">
              Drag to select a region
            </span>
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-medium text-[10px] text-muted-foreground">
              ESC
            </kbd>
            <span className="text-[10px] text-muted-foreground">or</span>
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-medium text-[10px] text-muted-foreground">
              {CAPTURE_HINT}
            </kbd>
            <span className="text-[10px] text-muted-foreground">to cancel</span>
          </div>
        </div>
      )}
      {/* AI caption callout for the most recently captured region */}
      {showCapturedRegionCallout && capturedRegion && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-4">
          <div className="pointer-events-auto w-full max-w-md rounded-lg border border-border bg-background/95 p-3 shadow-lg backdrop-blur-sm">
            <div className="flex items-center gap-1.5 font-medium text-muted-foreground text-xs uppercase tracking-wide">
              <ImageIcon className="size-3.5" />
              AI caption
              <span className="ml-1 text-muted-foreground normal-case tracking-normal">
                page {capturedRegion.pageNumber}
              </span>
              <button
                type="button"
                onClick={dismissCaption}
                className="-mr-1 ml-auto flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                title="Dismiss"
                aria-label="Dismiss caption"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
            {caption ? (
              <>
                <div className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-muted/30 p-2.5 text-foreground text-sm">
                  {caption}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1.5 text-xs"
                    onClick={() => void handleCopyCaption()}
                  >
                    {captionCopied ? (
                      <CheckIcon className="size-3.5 text-primary" />
                    ) : (
                      <CopyIcon className="size-3.5" />
                    )}
                    {captionCopied ? "Copied" : "Copy"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 text-xs"
                    disabled={captioning}
                    onClick={() => void runCaption()}
                  >
                    <RefreshCwIcon className="size-3.5" />
                    Regenerate
                  </Button>
                </div>
              </>
            ) : (
              <div className="mt-2">
                <Button
                  variant="default"
                  size="sm"
                  className="h-7 gap-1.5 text-xs"
                  disabled={captioning}
                  onClick={() => void runCaption()}
                >
                  {captioning ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <SparklesIcon className="size-3.5" />
                  )}
                  {captioning ? "Captioning…" : "Caption with AI"}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
