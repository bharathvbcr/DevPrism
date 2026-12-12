import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

const panelResizeMock = vi.fn();
let currentPanelSize = 15;

vi.mock("react-resizable-panels", () => {
  const Panel = React.forwardRef(function MockPanel(
    {
      children,
      defaultSize,
      className,
    }: {
      children?: React.ReactNode;
      defaultSize?: number;
      className?: string;
    },
    ref: React.Ref<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({
      getSize: () => currentPanelSize,
      resize: (size: number) => {
        currentPanelSize = size;
        panelResizeMock(size);
      },
      collapse: vi.fn(),
      expand: vi.fn(),
      isCollapsed: () => false,
      isExpanded: () => true,
      getId: () => "panel",
    }));
    return (
      <div
        data-testid="resizable-panel"
        data-default-size={defaultSize}
        className={className}
      >
        {children}
      </div>
    );
  });

  const PanelGroup = ({
    children,
    className,
  }: {
    children?: React.ReactNode;
    className?: string;
  }) => (
    <div data-testid="resizable-panel-group" className={className}>
      {children}
    </div>
  );

  const PanelResizeHandle = ({ className }: { className?: string }) => (
    <div data-testid="resizable-handle" className={className} />
  );

  return { Panel, PanelGroup, PanelResizeHandle };
});

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(() => Promise.resolve(() => {})),
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => null),
}));

vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => <div data-testid="latex-editor">LatexEditor</div>,
}));

vi.mock("@/components/workspace/editor/rich/rich-latex-editor", () => ({
  RichLatexEditor: () => (
    <div data-testid="rich-latex-editor">RichLatexEditor</div>
  ),
}));

vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => (
    <div data-testid="artifact-preview">ArtifactPreview</div>
  ),
}));

vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: ({
    onClose,
  }: {
    isDocked?: boolean;
    onClose?: () => void;
  }) => (
    <div data-testid="claude-chat-drawer">
      <button type="button" onClick={onClose}>
        Close AI
      </button>
    </div>
  ),
}));

vi.mock("@/components/command-palette", () => ({
  CommandPalette: () => null,
  OPEN_SIDEBAR_SECTION_EVENT: "devprism:open-sidebar-section",
}));

vi.mock("@/components/workspace/bibliography-panel", () => ({
  BibliographyPanel: () => <div data-testid="bibliography-panel">BibTeX</div>,
  BibliographyHeader: () => <span>BibTeX</span>,
}));

vi.mock("@/components/workspace/zotero-panel", () => ({
  ZoteroPanel: () => <div data-testid="zotero-panel">Zotero</div>,
  ZoteroHeader: () => <span>Zotero</span>,
}));

vi.mock("@/components/workspace/comments-panel", () => ({
  CommentsPanel: () => <div data-testid="comments-panel">Comments</div>,
  CommentsHeader: () => <span>Comments</span>,
}));

vi.mock("@/components/workspace/outline-panel", () => ({
  OutlinePanel: () => <div data-testid="outline-panel">Outline</div>,
}));

vi.mock("@/components/workspace/resume-organizer", () => ({
  ResumeOrganizerPanel: () => (
    <div data-testid="resume-organizer-panel">Resume Organizer</div>
  ),
}));

vi.mock("@/components/workspace/space-features-bar", () => ({
  SpaceFeaturesBar: () => null,
}));

vi.mock("@/hooks/use-compile-request", () => ({
  useCompileRequest: () => {},
}));

import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { useDocumentStore } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { typstDiagnosticsRegistry } from "@/lib/typst-diagnostics";

const ALL_SIDEBAR_SECTIONS = [
  { id: "files", label: "Files" },
  { id: "outline", label: "Outline" },
  { id: "resume-organizer", label: "Resume Organizer" },
  { id: "bibliography", label: "BibTeX" },
  { id: "zotero", label: "Zotero" },
  { id: "comments", label: "Comments" },
  { id: "environment", label: "Environment" },
] as const;

describe("WorkspaceLayout single collapsible sidebar", () => {
  beforeEach(() => {
    localStorage.clear();
    panelResizeMock.mockClear();
    currentPanelSize = 18;

    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now() + 500);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/tmp/research-paper",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/tmp/research-paper/main.tex",
          content: "\\documentclass{article}",
          type: "tex",
        },
      ],
      activeFileId: "main.tex",
      folders: [],
      compileError: null,
    });

    useEditorTabsStore.setState({
      tabs: [
        {
          id: "main.tex",
          path: "main.tex",
          title: "main.tex",
          isDirty: false,
          isPinned: false,
        },
      ],
      activeTabId: "main.tex",
      tabHistory: ["main.tex"],
      agentTabIds: [],
    });

    usePreviewStore.setState({ visible: true });

    useClaudeChatStore.setState({
      tabs: [],
    });

    typstDiagnosticsRegistry.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    typstDiagnosticsRegistry.clear();
  });

  it("omits the outer Activity Bar and lets all 7 sidebar sections stay active", () => {
    render(<WorkspaceLayout />);

    expect(
      screen.queryByRole("toolbar", { name: "Activity Bar" }),
    ).not.toBeInTheDocument();

    for (const section of ALL_SIDEBAR_SECTIONS) {
      const tab = screen.getByRole("tab", { name: section.label });
      fireEvent.click(tab);
      expect(tab).toHaveAttribute("aria-selected", "true");
      expect(localStorage.getItem("devprism.sidebarSection")).toBe(section.id);
    }
  });

  it("collapses to a single 48px rail and expands back to saved width when clicking a section", () => {
    render(<WorkspaceLayout />);

    // Only one accessible Settings trigger when expanded
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);

    // Open LayoutPaneSwitcher and toggle Sidebar off
    fireEvent.pointerDown(screen.getByRole("button", { name: "Layout" }));
    const sidebarSwitch = screen.getByRole("switch", { name: "Sidebar" });
    fireEvent.click(sidebarSwitch);
    fireEvent.keyDown(document.body, { key: "Escape" });

    // Still no outer Activity Bar, and still only one accessible Settings button (in collapsed rail)
    expect(
      screen.queryByRole("toolbar", { name: "Activity Bar" }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);

    // Clicking BibTeX in the collapsed rail expands back to saved size (18) and activates BibTeX
    panelResizeMock.mockClear();
    const collapsedBibButton = screen.getByRole("button", {
      name: "Open BibTeX",
    });
    fireEvent.click(collapsedBibButton);

    expect(panelResizeMock).toHaveBeenCalledWith(18);
    expect(screen.getByRole("tab", { name: "BibTeX" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);
  });

  it("toggles Problems and AI Assistant from EditorTabStrip without altering the active sidebar section", () => {
    typstDiagnosticsRegistry.set("main.typ", [
      {
        file: "main.typ",
        line: 12,
        column: 1,
        message: "Undefined symbol",
        severity: "error",
        hints: [],
      },
      {
        file: "main.typ",
        line: 20,
        column: 3,
        message: "Overfull box",
        severity: "warning",
        hints: [],
      },
    ]);

    useClaudeChatStore.setState({
      tabs: [
        {
          id: "chat-1",
          title: "Chat",
          messages: [],
          isStreaming: true,
        } as unknown as typeof useClaudeChatStore extends {
          getState: () => { tabs: (infer T)[] };
        }
          ? T
          : never,
      ],
    });

    render(<WorkspaceLayout />);

    // Activate Comments section
    const commentsTab = screen.getByRole("tab", { name: "Comments" });
    fireEvent.click(commentsTab);
    expect(commentsTab).toHaveAttribute("aria-selected", "true");

    // Verify diagnostic badge & streaming indicator are rendered in relocated buttons
    const problemsBtn = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });
    expect(screen.getByTestId("problems-diagnostic-badge")).toHaveTextContent(
      "2",
    );
    expect(
      screen.getByTestId("assistant-streaming-indicator"),
    ).toBeInTheDocument();

    // Toggle Problems open — Comments must remain active
    fireEvent.click(problemsBtn);
    expect(problemsBtn).toHaveAttribute("aria-pressed", "true");
    expect(commentsTab).toHaveAttribute("aria-selected", "true");

    // Toggle AI Assistant open — Comments must remain active and drawer mounts
    const aiBtn = screen.getByRole("button", { name: "Toggle AI Assistant" });
    fireEvent.click(aiBtn);
    expect(aiBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("claude-chat-drawer")).toBeInTheDocument();
    expect(commentsTab).toHaveAttribute("aria-selected", "true");
  });

  it("keeps Problems and AI Assistant triggers accessible via fallback bar when code pane is hidden", () => {
    render(<WorkspaceLayout />);

    // Hide the Code pane via LayoutPaneSwitcher
    fireEvent.pointerDown(screen.getByRole("button", { name: "Layout" }));
    const codeSwitch = screen.getByRole("switch", { name: "Code" });
    act(() => {
      fireEvent.click(codeSwitch);
    });
    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(screen.queryByTestId("latex-editor")).not.toBeInTheDocument();
    expect(
      screen.getByRole("toolbar", { name: "Workspace utility controls" }),
    ).toBeInTheDocument();

    const problemsBtn = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });
    const aiBtn = screen.getByRole("button", { name: "Toggle AI Assistant" });

    fireEvent.click(problemsBtn);
    expect(problemsBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(aiBtn);
    expect(aiBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("claude-chat-drawer")).toBeInTheDocument();
  });
});
