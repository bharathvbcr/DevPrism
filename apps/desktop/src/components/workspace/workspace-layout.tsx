import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Panel,
  PanelGroup,
  type ImperativePanelHandle,
} from "react-resizable-panels";
import {
  Sidebar,
  SIDEBAR_SECTIONS,
  SIDEBAR_SECTION_STORAGE_KEY,
  isSidebarSection,
  readStoredSidebarSection,
  type SidebarSection,
} from "./sidebar";
import { LatexEditor } from "./editor/latex-editor";
import { RichLatexEditor } from "./editor/rich/rich-latex-editor";
import { ArtifactPreview } from "./preview/artifact-preview";
import { WorkspacePanelResizeHandle } from "./panel-resize-handle";
import { WorkspaceLoadingSkeleton } from "./workspace-loading-skeleton";
import { WorkspaceBannerBar } from "./workspace-banner-bar";
import { WorkspaceFocusProvider } from "./workspace-focus-context";
import {
  CommandPalette,
  OPEN_SIDEBAR_SECTION_EVENT,
} from "@/components/command-palette";
import { ClaudeChatDrawer } from "@/components/claude-chat/claude-chat-drawer";
import { ScopedErrorBoundary } from "@/components/scoped-error-boundary";
import { EditorTabStrip } from "./editor-tab-strip";
import { ProblemsDock } from "./problems-dock";
import { ReplacePreviewDrawer } from "./replace-preview-drawer";
import { useProjectSearchStore } from "@/stores/project-search-store";
import { useCommentsStore } from "@/stores/comments-store";
import { useDocumentStore } from "@/stores/document-store";
import { useEditorViewModeStore } from "@/stores/editor-view-mode-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useVariantsStore } from "@/stores/variants-store";
import { useWorkspaceBannerStore } from "@/stores/workspace-banner-store";
import { useCompileRequest } from "@/hooks/use-compile-request";
import { useClaudeEvents } from "@/hooks/use-claude-events";
import { useSpaceFeatures } from "@/hooks/use-space-features";
import {
  buildCompileFixPrompt,
  parseCompileErrors,
} from "@/lib/latex-compiler";
import { canUseAiAssist } from "@/lib/ai-assist";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { useSettingsStore } from "@/stores/settings-store";
import { isNativeBackend } from "@/lib/agent-backend";
import { dispatchOpenSettings } from "@/lib/home-flow-events";
import {
  CHAT_DRAWER_OPEN_EVENT,
  CHAT_DRAWER_TOGGLE_EVENT,
  type ChatDrawerOpenDetail,
} from "@/lib/chat-drawer-events";
import {
  getAllTypstDiagnostics,
  typstDiagnosticsRegistry,
} from "@/lib/typst-diagnostics";
import {
  getAllLatexDiagnostics,
  latexDiagnosticsRegistry,
} from "@/lib/latex-diagnostics";
import { AlertCircleIcon, MessageCircleIcon, SettingsIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type ActivityView = SidebarSection;

export function allocatePanels(sidebarPct: number, problemsPct: number) {
  const clampedSidebar = Math.min(Math.max(sidebarPct, 15), 30);
  const clampedProblems = Math.min(Math.max(problemsPct, 10), 40);
  const mainEditorPct = 100 - clampedSidebar - clampedProblems;
  return {
    clampedSidebar,
    clampedProblems,
    mainEditorPct,
    total: clampedSidebar + clampedProblems + mainEditorPct,
  };
}

const SIDEBAR_DEFAULT_SIZE = 15;
const EDITOR_PREVIEW_DEFAULT_SIZE = 50;
const SIDEBAR_MIN_SIZE = 10;
const SIDEBAR_ANIMATION_MS = 280;

function easeInOutSmooth(progress: number) {
  return progress * progress * (3 - 2 * progress);
}

export function WorkspaceLayout() {
  useCompileRequest();
  useClaudeEvents();
  const initialized = useDocumentStore((s) => s.initialized);
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const ownerRoot = useVariantsStore((s) => s.ownerRoot);
  const projectTitle = useMemo(() => {
    const source = (ownerRoot ?? projectRoot)?.replace(/[\\/]+$/, "");
    return source?.split(/[/\\]/).pop() || "Workspace";
  }, [ownerRoot, projectRoot]);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  // Rich (Word-like) editing applies to .tex files only.
  const activeIsTex = useDocumentStore((s) => {
    const f = s.files.find((file) => file.id === s.activeFileId);
    return f?.type === "tex";
  });
  const editorViewMode = useEditorViewModeStore((s) => s.mode);
  const setEditorViewMode = useEditorViewModeStore((s) => s.setMode);
  const compileError = useDocumentStore((s) => s.compileError);
  const aiCompileAssist = useSettingsStore((s) => s.aiCompileAssist);
  const agentBackend = useSettingsStore((s) => s.agentBackend);
  const isNative = isNativeBackend(agentBackend);
  const previewVisible = usePreviewStore((s) => s.visible);
  const setPreviewVisible = usePreviewStore((s) => s.setVisible);
  const showWorkspaceBanner = useWorkspaceBannerStore((s) => s.show);
  const dismissWorkspaceBanner = useWorkspaceBannerStore((s) => s.dismiss);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const activityTabsRef = useRef<HTMLDivElement>(null);
  const sidebarPanelRef = useRef<ImperativePanelHandle>(null);
  const editorPanelRef = useRef<ImperativePanelHandle>(null);
  const previewPanelRef = useRef<ImperativePanelHandle>(null);
  const sidebarAnimationFrameRef = useRef<number | null>(null);
  const sidebarAnimatingRef = useRef(false);
  const expandedSidebarSizeRef = useRef(SIDEBAR_DEFAULT_SIZE);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const sidebarCollapsedRef = useRef(false);
  const [codeVisible, setCodeVisible] = useState(true);
  const assistantPanelRef = useRef<ImperativePanelHandle>(null);
  const { kind: spaceKind } = useSpaceFeatures();
  const isResumeSpace = spaceKind === "resume";
  const visibleSections = useMemo(
    () =>
      isResumeSpace
        ? SIDEBAR_SECTIONS
        : SIDEBAR_SECTIONS.filter((s) => s.id !== "resume-organizer"),
    [isResumeSpace],
  );
  const [activeSection, setActiveSection] = useState<SidebarSection>(
    readStoredSidebarSection,
  );
  const effectiveActiveSection: SidebarSection =
    !isResumeSpace && activeSection === "resume-organizer"
      ? "files"
      : activeSection;
  const [problemsDockOpen, setProblemsDockOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const assistantOpenRef = useRef(false);
  assistantOpenRef.current = assistantOpen;
  const assistantPaneRef = useRef<HTMLDivElement>(null);
  const assistantFocusReturnRef = useRef<HTMLElement | null>(null);
  const [typstDiagCount, setTypstDiagCount] = useState(
    () => getAllTypstDiagnostics().length,
  );
  const [latexDiagCount, setLatexDiagCount] = useState(
    () => getAllLatexDiagnostics().length,
  );

  const openCommentCount = useCommentsStore(
    (s) => s.comments.filter((c) => c.status === "open").length,
  );

  const anyStreaming = useClaudeChatStore((s) =>
    s.tabs.some((t) => t.isStreaming),
  );

  useEffect(() => {
    if (!isResumeSpace && activeSection === "resume-organizer") {
      setActiveSection("files");
    }
  }, [activeSection, isResumeSpace]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_SECTION_STORAGE_KEY, effectiveActiveSection);
    } catch {
      // ignore persistence failures
    }
  }, [effectiveActiveSection]);

  useEffect(() => {
    const updateDiags = () => {
      const diags = getAllTypstDiagnostics();
      setTypstDiagCount(diags.length);
    };
    updateDiags();
    return typstDiagnosticsRegistry.subscribe(updateDiags);
  }, []);

  useEffect(() => {
    const updateLatexDiags = () => {
      setLatexDiagCount(getAllLatexDiagnostics().length);
    };
    updateLatexDiags();
    return latexDiagnosticsRegistry.subscribe(updateLatexDiags);
  }, []);

  const diagnosticCount =
    typstDiagCount > 0
      ? typstDiagCount
      : latexDiagCount > 0
        ? latexDiagCount
        : compileError
          ? parseCompileErrors(compileError).length
          : 0;

  const captureAssistantOpenerFocus = useCallback(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el && el !== document.body && !assistantPaneRef.current?.contains(el)) {
      assistantFocusReturnRef.current = el;
    }
  }, []);

  const restoreAssistantFocus = useCallback(() => {
    requestAnimationFrame(() => {
      const el = assistantFocusReturnRef.current;
      if (el?.isConnected) {
        el.focus({ preventScroll: true });
      }
      assistantFocusReturnRef.current = null;
    });
  }, []);

  const openAssistant = useCallback(
    (options?: ChatDrawerOpenDetail) => {
      captureAssistantOpenerFocus();
      assistantOpenRef.current = true;
      setAssistantOpen(true);
      if (options?.focusComposer) {
        useClaudeChatStore.getState().requestComposerFocus();
      }
    },
    [captureAssistantOpenerFocus],
  );

  const closeAssistant = useCallback(() => {
    assistantOpenRef.current = false;
    setAssistantOpen(false);
    restoreAssistantFocus();
  }, [restoreAssistantFocus]);

  const toggleAssistant = useCallback(() => {
    if (assistantOpenRef.current) {
      closeAssistant();
    } else {
      openAssistant();
    }
  }, [closeAssistant, openAssistant]);

  useEffect(() => {
    const onToggle = () => toggleAssistant();
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<ChatDrawerOpenDetail>).detail;
      openAssistant(detail);
    };
    window.addEventListener(CHAT_DRAWER_TOGGLE_EVENT, onToggle);
    window.addEventListener(CHAT_DRAWER_OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener(CHAT_DRAWER_TOGGLE_EVENT, onToggle);
      window.removeEventListener(CHAT_DRAWER_OPEN_EVENT, onOpen);
    };
  }, [openAssistant, toggleAssistant]);

  const animateSidebarToSize = useCallback((targetSize: number) => {
    const sidebarPanel = sidebarPanelRef.current;
    if (!sidebarPanel) return;

    if (sidebarAnimationFrameRef.current !== null) {
      window.cancelAnimationFrame(sidebarAnimationFrameRef.current);
    }

    const startSize = sidebarPanel.getSize();
    const sizeDelta = targetSize - startSize;
    const startedAt = performance.now();
    sidebarAnimatingRef.current = true;

    const step = (now: number) => {
      const progress = Math.min((now - startedAt) / SIDEBAR_ANIMATION_MS, 1);
      const nextSize = startSize + sizeDelta * easeInOutSmooth(progress);

      sidebarPanel.resize(nextSize);

      if (progress < 1) {
        sidebarAnimationFrameRef.current = window.requestAnimationFrame(step);
        return;
      }

      if (targetSize <= 0) {
        sidebarPanel.collapse?.();
        sidebarPanel.resize(0);
      } else {
        sidebarPanel.resize(targetSize);
      }
      sidebarAnimationFrameRef.current = null;
      sidebarAnimatingRef.current = false;
    };

    sidebarAnimationFrameRef.current = window.requestAnimationFrame(step);
  }, []);

  const setSidebarPaneCollapsed = useCallback(
    (nextCollapsed: boolean) => {
      sidebarCollapsedRef.current = nextCollapsed;
      setSidebarCollapsed(nextCollapsed);

      const sidebarPanel = sidebarPanelRef.current;
      if (!sidebarPanel) return;

      if (!nextCollapsed) {
        animateSidebarToSize(expandedSidebarSizeRef.current);
      } else {
        const currentSize = sidebarPanel.getSize();
        if (!sidebarAnimatingRef.current && currentSize >= SIDEBAR_MIN_SIZE) {
          expandedSidebarSizeRef.current = currentSize;
        }
        animateSidebarToSize(0);
      }
    },
    [animateSidebarToSize],
  );

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarPaneCollapsed(!sidebarCollapsedRef.current);
  }, [setSidebarPaneCollapsed]);

  const handleActivitySectionClick = useCallback(
    (section: SidebarSection) => {
      if (effectiveActiveSection === section && !sidebarCollapsedRef.current) {
        setSidebarPaneCollapsed(true);
        return;
      }
      setActiveSection(section);
      if (sidebarCollapsedRef.current) {
        setSidebarPaneCollapsed(false);
      }
    },
    [effectiveActiveSection, setSidebarPaneCollapsed],
  );

  const handleSectionChange = useCallback((nextSection: SidebarSection) => {
    setActiveSection(nextSection);
  }, []);

  const handleActivityTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const navKeys = [
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "Home",
        "End",
      ];
      if (!navKeys.includes(event.key)) return;
      event.preventDefault();

      const count = visibleSections.length;
      if (count === 0) return;
      const foundIndex = visibleSections.findIndex(
        (s) => s.id === effectiveActiveSection,
      );
      const current = foundIndex >= 0 ? foundIndex : 0;
      let next = current;
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        next = (current - 1 + count) % count;
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        next = (current + 1) % count;
      } else if (event.key === "Home") {
        next = 0;
      } else if (event.key === "End") {
        next = count - 1;
      }

      const nextId = visibleSections[next].id;
      setActiveSection(nextId);
      if (sidebarCollapsedRef.current) {
        setSidebarPaneCollapsed(false);
      }
      activityTabsRef.current
        ?.querySelector<HTMLButtonElement>(`#sidebar-tab-${nextId}`)
        ?.focus();
    },
    [effectiveActiveSection, setSidebarPaneCollapsed, visibleSections],
  );

  // Open a sidebar section on request (e.g. from the command palette).
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { section?: string; focus?: "search" | "replace" }
        | undefined;
      const nextSection = detail?.section;
      if (
        nextSection &&
        isSidebarSection(nextSection) &&
        (nextSection !== "resume-organizer" || isResumeSpace)
      ) {
        setActiveSection(nextSection);
        if (sidebarCollapsedRef.current) {
          setSidebarPaneCollapsed(false);
        }
        if (nextSection === "search") {
          const searchStore = useProjectSearchStore.getState();
          if (detail?.focus === "replace") {
            searchStore.requestFocusReplace();
          } else {
            searchStore.requestFocusSearch();
          }
        }
      }
    };
    window.addEventListener(OPEN_SIDEBAR_SECTION_EVENT, handler);
    return () =>
      window.removeEventListener(OPEN_SIDEBAR_SECTION_EVENT, handler);
  }, [isResumeSpace, setSidebarPaneCollapsed]);

  // Cmd/Ctrl+Shift+F (Find in Project) and Cmd/Ctrl+Shift+H (Replace in Project).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== "f" && key !== "h") return;
      e.preventDefault();
      setActiveSection("search");
      if (sidebarCollapsedRef.current) {
        setSidebarPaneCollapsed(false);
      }
      const searchStore = useProjectSearchStore.getState();
      if (key === "h") {
        searchStore.requestFocusReplace();
      } else {
        searchStore.requestFocusSearch();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [setSidebarPaneCollapsed]);

  const setSidebarVisible = useCallback(
    (visible: boolean) => {
      setSidebarPaneCollapsed(!visible);
    },
    [setSidebarPaneCollapsed],
  );

  const resetSidebarSize = useCallback(() => {
    if (sidebarCollapsed) {
      setSidebarPaneCollapsed(false);
    }
    sidebarPanelRef.current?.resize(SIDEBAR_DEFAULT_SIZE);
    expandedSidebarSizeRef.current = SIDEBAR_DEFAULT_SIZE;
  }, [setSidebarPaneCollapsed, sidebarCollapsed]);

  const resetEditorPreviewSplit = useCallback(() => {
    editorPanelRef.current?.resize(EDITOR_PREVIEW_DEFAULT_SIZE);
    previewPanelRef.current?.resize(EDITOR_PREVIEW_DEFAULT_SIZE);
  }, []);

  const setCodePaneVisible = useCallback(
    (visible: boolean) => {
      if (!visible && !previewVisible) {
        setPreviewVisible(true);
      }
      setCodeVisible(visible);
    },
    [previewVisible, setPreviewVisible],
  );

  const setPdfPaneVisible = useCallback(
    (visible: boolean) => {
      if (!visible && !codeVisible) {
        setCodeVisible(true);
      }
      setPreviewVisible(visible);
    },
    [codeVisible, setPreviewVisible],
  );

  // Cmd+\ / Ctrl+\ toggles the PDF preview pane.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setPdfPaneVisible(!previewVisible);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [previewVisible, setPdfPaneVisible]);

  // Surface compile failures in a dismissable banner (persists across panes).
  useEffect(() => {
    const dedupeKey = "compile-error";
    if (compileError) {
      const firstLine =
        compileError
          .split(/\s*[!\n]\s*/)
          .map((s) => s.trim())
          .find((s) => s.length > 0 && s !== "Compilation failed") ??
        "Your document failed to compile.";
      const message =
        firstLine.length > 140 ? `${firstLine.slice(0, 137)}…` : firstLine;
      const existing = useWorkspaceBannerStore
        .getState()
        .banners.find((b) => b.dedupeKey === dedupeKey);
      if (
        existing &&
        existing.title === "Compilation failed" &&
        existing.message === message
      ) {
        return;
      }
      const fixWithAiAvailable =
        (aiCompileAssist || isNative) && canUseAiAssist();
      showWorkspaceBanner({
        kind: "error",
        dedupeKey,
        title: "Compilation failed",
        message,
        ...(fixWithAiAvailable
          ? {
              secondaryActionLabel: "Fix with AI",
              onSecondaryAction: () => {
                const prompt = buildCompileFixPrompt();
                if (prompt)
                  void useClaudeChatStore.getState().sendPrompt(prompt);
              },
            }
          : {}),
        actionLabel: "Show preview",
        onAction: () => setPreviewVisible(true),
      });
      return;
    }

    const banner = useWorkspaceBannerStore
      .getState()
      .banners.find((b) => b.dedupeKey === dedupeKey);
    if (banner) dismissWorkspaceBanner(banner.id);
  }, [
    aiCompileAssist,
    compileError,
    dismissWorkspaceBanner,
    isNative,
    setPreviewVisible,
    showWorkspaceBanner,
  ]);

  const layoutControls = useMemo(
    () => ({
      codeVisible,
      pdfVisible: previewVisible,
      sidebarVisible: !sidebarCollapsed,
      setCodeVisible: setCodePaneVisible,
      setPdfVisible: setPdfPaneVisible,
      setSidebarVisible,
    }),
    [
      codeVisible,
      previewVisible,
      setCodePaneVisible,
      setPdfPaneVisible,
      setSidebarVisible,
      sidebarCollapsed,
    ],
  );

  useEffect(() => {
    return () => {
      if (sidebarAnimationFrameRef.current !== null) {
        window.cancelAnimationFrame(sidebarAnimationFrameRef.current);
      }
    };
  }, []);

  if (!initialized) {
    return <WorkspaceLoadingSkeleton projectTitle={projectTitle} />;
  }

  return (
    <div ref={workspaceRef} className="flex h-full flex-col">
      <WorkspaceBannerBar />
      <div className="flex min-h-0 flex-1 flex-row">
        {/* Activity Bar Rail */}
        <nav
          aria-label="Workspace navigation"
          className="z-20 flex w-12 shrink-0 select-none flex-col border-border border-r bg-muted/30"
        >
          <div
            role="toolbar"
            aria-label="Activity Bar"
            className="flex h-full flex-col items-center justify-between py-2"
          >
            <div
              ref={activityTabsRef}
              role="tablist"
              aria-orientation="vertical"
              aria-label="Workspace sections"
              onKeyDown={handleActivityTabKeyDown}
              className="flex flex-col items-center gap-1.5"
            >
              {visibleSections.map((sectionItem) => {
                const isSelected = effectiveActiveSection === sectionItem.id;
                const isActive = isSelected && !sidebarCollapsed;
                const Icon = sectionItem.icon;
                return (
                  <button
                    key={sectionItem.id}
                    id={`sidebar-tab-${sectionItem.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-controls={`sidebar-panel-${sectionItem.id}`}
                    tabIndex={isSelected ? 0 : -1}
                    aria-label={sectionItem.label}
                    data-active={isActive}
                    onClick={() => handleActivitySectionClick(sectionItem.id)}
                    title={sectionItem.label}
                    className={cn(
                      "relative flex size-9 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                      isActive
                        ? "border-l-2 border-l-primary bg-accent font-medium text-accent-foreground"
                        : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                    )}
                  >
                    <Icon className="size-4" />
                    {sectionItem.id === "comments" && openCommentCount > 0 && (
                      <>
                        <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warning" />
                        <span className="sr-only">
                          {openCommentCount} open comments
                        </span>
                      </>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-col items-center gap-1.5">
              <button
                type="button"
                aria-label="Problems & Diagnostics"
                aria-pressed={problemsDockOpen}
                data-active={problemsDockOpen}
                onClick={() => setProblemsDockOpen((prev) => !prev)}
                title="Problems & Diagnostics"
                className={cn(
                  "relative flex size-9 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                  problemsDockOpen
                    ? "border-l-2 border-l-primary bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                )}
              >
                <AlertCircleIcon className="size-4" />
                {diagnosticCount > 0 && (
                  <span className="absolute -top-1 -right-1 flex size-3.5 items-center justify-center rounded-full bg-destructive font-bold text-[9px] text-destructive-foreground">
                    {diagnosticCount > 9 ? "9+" : diagnosticCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                aria-label="Toggle AI Assistant"
                aria-pressed={assistantOpen}
                data-active={assistantOpen}
                onClick={toggleAssistant}
                title="Toggle AI Assistant"
                className={cn(
                  "relative flex size-9 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                  assistantOpen
                    ? "border-l-2 border-l-primary bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                )}
              >
                <MessageCircleIcon className="size-4" />
                {anyStreaming && (
                  <span className="absolute -top-0.5 -right-0.5 flex size-2.5">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60 opacity-75" />
                    <span className="relative inline-flex size-2.5 rounded-full bg-primary" />
                  </span>
                )}
              </button>
              <button
                type="button"
                aria-label="Settings"
                onClick={() => dispatchOpenSettings()}
                title="Settings"
                className="flex size-9 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <SettingsIcon className="size-4" />
              </button>
            </div>
          </div>
        </nav>

        {/* Main Resizable Panel Group */}
        <WorkspaceFocusProvider>
          <PanelGroup direction="horizontal" className="min-h-0 flex-1">
            <Panel
              ref={sidebarPanelRef}
              defaultSize={SIDEBAR_DEFAULT_SIZE}
              minSize={SIDEBAR_MIN_SIZE}
              maxSize={25}
              collapsible
              collapsedSize={0}
              onCollapse={() => {
                sidebarCollapsedRef.current = true;
                setSidebarCollapsed(true);
              }}
              onExpand={() => {
                sidebarCollapsedRef.current = false;
                setSidebarCollapsed(false);
              }}
              onResize={(size) => {
                if (!sidebarAnimatingRef.current && size >= SIDEBAR_MIN_SIZE) {
                  expandedSidebarSizeRef.current = size;
                }
              }}
              className="min-w-0 overflow-hidden"
            >
              <aside
                aria-label="Workspace sidebar"
                data-workspace-pane="sidebar"
                className="h-full min-h-0 overflow-hidden"
              >
                <ScopedErrorBoundary
                  scope="workspace-sidebar"
                  variant="pane"
                  title="Sidebar couldn't load"
                  description="The sidebar ran into an unexpected problem. Your other panes remain active."
                  retryLabel="Retry pane"
                  resetKeys={[effectiveActiveSection]}
                >
                  <Sidebar
                    collapsed={sidebarCollapsed}
                    onToggleCollapsed={toggleSidebarCollapsed}
                    section={effectiveActiveSection}
                    onSectionChange={handleSectionChange}
                    layoutControls={layoutControls}
                  />
                </ScopedErrorBoundary>
              </aside>
            </Panel>

            <WorkspacePanelResizeHandle
              onReset={resetSidebarSize}
              aria-label="Resize sidebar"
            />

            <Panel
              defaultSize={100 - SIDEBAR_DEFAULT_SIZE}
              minSize={50}
              className="min-w-0"
            >
              <main className="flex h-full min-h-0 flex-col">
                <h1 className="sr-only">{projectTitle}</h1>
                <PanelGroup direction="horizontal" className="min-h-0 flex-1">
                  {codeVisible && (
                    <Panel
                      ref={editorPanelRef}
                      defaultSize={
                        previewVisible
                          ? assistantOpen
                            ? 35
                            : EDITOR_PREVIEW_DEFAULT_SIZE
                          : assistantOpen
                            ? 70
                            : 100
                      }
                      minSize={25}
                      className="min-w-0"
                    >
                      <div
                        data-workspace-pane="editor"
                        className="flex h-full min-h-0 flex-col overflow-hidden"
                      >
                        <ScopedErrorBoundary
                          scope="workspace-editor"
                          variant="pane"
                          title="Editor couldn't load"
                          description="The editor ran into an unexpected problem. Your other panes remain active."
                          retryLabel="Retry pane"
                          resetKeys={[activeFileId, editorViewMode]}
                          secondaryAction={
                            editorViewMode === "rich"
                              ? {
                                  label: "Switch to source editor",
                                  onClick: (reset) => {
                                    setEditorViewMode("source");
                                    reset();
                                  },
                                }
                              : undefined
                          }
                        >
                          <EditorTabStrip />
                          <div className="relative min-h-0 flex-1 overflow-hidden">
                            {editorViewMode === "rich" && activeIsTex ? (
                              <RichLatexEditor />
                            ) : (
                              <LatexEditor />
                            )}
                          </div>
                          <ReplacePreviewDrawer />
                          <ProblemsDock
                            isOpen={problemsDockOpen}
                            onToggle={() => setProblemsDockOpen(false)}
                          />
                        </ScopedErrorBoundary>
                      </div>
                    </Panel>
                  )}

                  {assistantOpen && (
                    <>
                      <WorkspacePanelResizeHandle aria-label="Resize assistant panel" />
                      <Panel
                        ref={assistantPanelRef}
                        defaultSize={30}
                        minSize={20}
                        maxSize={45}
                        className="min-w-0"
                      >
                        <div
                          ref={assistantPaneRef}
                          data-workspace-pane="assistant"
                          className="h-full min-h-0"
                        >
                          <ScopedErrorBoundary
                            scope="workspace-assistant"
                            variant="pane"
                            title="Assistant couldn't load"
                            description="The assistant pane ran into an unexpected problem. You can retry or close it."
                            retryLabel="Retry pane"
                            secondaryAction={{
                              label: "Close assistant",
                              onClick: (reset) => {
                                closeAssistant();
                                reset();
                              },
                            }}
                          >
                            <ClaudeChatDrawer
                              isDocked
                              onClose={closeAssistant}
                            />
                          </ScopedErrorBoundary>
                        </div>
                      </Panel>
                    </>
                  )}

                  {codeVisible && previewVisible && (
                    <WorkspacePanelResizeHandle
                      onReset={resetEditorPreviewSplit}
                      aria-label="Resize editor and preview"
                    />
                  )}

                  {previewVisible && (
                    <Panel
                      ref={previewPanelRef}
                      defaultSize={
                        codeVisible
                          ? assistantOpen
                            ? 35
                            : EDITOR_PREVIEW_DEFAULT_SIZE
                          : assistantOpen
                            ? 70
                            : 100
                      }
                      minSize={25}
                      className="min-w-0"
                    >
                      <div
                        data-workspace-pane="preview"
                        className="h-full min-h-0"
                      >
                        <ScopedErrorBoundary
                          scope="workspace-preview"
                          variant="pane"
                          title="Preview couldn't load"
                          description="The document preview ran into an unexpected problem. Your editor remains active."
                          retryLabel="Retry pane"
                          resetKeys={[activeFileId]}
                        >
                          <ArtifactPreview />
                        </ScopedErrorBoundary>
                      </div>
                    </Panel>
                  )}
                </PanelGroup>
              </main>
            </Panel>
          </PanelGroup>
        </WorkspaceFocusProvider>
      </div>
      <CommandPalette />
    </div>
  );
}
