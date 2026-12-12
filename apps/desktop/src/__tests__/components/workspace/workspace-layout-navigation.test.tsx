import React, { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import {
  SIDEBAR_SECTIONS,
  SIDEBAR_SECTION_STORAGE_KEY,
} from "@/components/workspace/sidebar";
import { OPEN_SIDEBAR_SECTION_EVENT } from "@/components/command-palette";
import { useDocumentStore } from "@/stores/document-store";
import { useCommentsStore } from "@/stores/comments-store";
import { useVariantsStore } from "@/stores/variants-store";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("1.4.0"),
}));

// Track imperative panel resize/collapse calls and simulate panel size state.
const panelState = {
  size: 15,
  collapsed: false,
  resizeCalls: [] as number[],
  collapseCalls: 0,
  onResize: undefined as ((size: number) => void) | undefined,
  onCollapse: undefined as (() => void) | undefined,
  onExpand: undefined as (() => void) | undefined,
};

vi.mock("react-resizable-panels", () => {
  const PanelGroup = ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => (
    <div data-testid="panel-group" className={className}>
      {children}
    </div>
  );

  const Panel = forwardRef(
    (
      {
        children,
        className,
        defaultSize = 15,
        collapsible,
        collapsedSize,
        onResize,
        onCollapse,
        onExpand,
      }: {
        children: React.ReactNode;
        className?: string;
        defaultSize?: number;
        collapsible?: boolean;
        collapsedSize?: number;
        onResize?: (size: number) => void;
        onCollapse?: () => void;
        onExpand?: () => void;
      },
      ref,
    ) => {
      if (collapsible) {
        panelState.onResize = onResize;
        panelState.onCollapse = onCollapse;
        panelState.onExpand = onExpand;
      }

      useImperativeHandle(ref, () => ({
        getSize: () => (collapsible ? panelState.size : defaultSize),
        resize: (nextSize: number) => {
          if (!collapsible) return;
          panelState.size = nextSize;
          panelState.resizeCalls.push(nextSize);
          onResize?.(nextSize);
          if (nextSize <= 0 && !panelState.collapsed) {
            panelState.collapsed = true;
            onCollapse?.();
          } else if (nextSize > 0 && panelState.collapsed) {
            panelState.collapsed = false;
            onExpand?.();
          }
        },
        collapse: () => {
          if (!collapsible) return;
          panelState.collapseCalls += 1;
          panelState.size = collapsedSize ?? 0;
          panelState.collapsed = true;
          onCollapse?.();
        },
        expand: () => {
          if (!collapsible) return;
          panelState.collapsed = false;
          onExpand?.();
        },
        isCollapsed: () => (collapsible ? panelState.collapsed : false),
        isExpanded: () => (collapsible ? !panelState.collapsed : true),
        getId: () => "panel",
      }));

      return (
        <div
          data-testid={collapsible ? "sidebar-panel" : "content-panel"}
          data-collapsed-size={collapsedSize}
          className={className}
        >
          {children}
        </div>
      );
    },
  );
  Panel.displayName = "MockPanel";

  const PanelResizeHandle = ({
    children,
    className,
  }: {
    children?: React.ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>;

  return { Panel, PanelGroup, PanelResizeHandle };
});

vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => <div data-testid="latex-editor" />,
}));
vi.mock("@/components/workspace/editor/rich/rich-latex-editor", () => ({
  RichLatexEditor: () => <div data-testid="rich-latex-editor" />,
}));
vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => <div data-testid="artifact-preview" />,
}));
vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="editor-tab-strip" />,
}));
vi.mock("@/components/workspace/workspace-banner-bar", () => ({
  WorkspaceBannerBar: () => null,
}));
vi.mock("@/components/workspace/space-features-bar", () => ({
  SpaceFeaturesBar: () => null,
}));
vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: () => <div data-testid="claude-chat-drawer" />,
}));
vi.mock("@/lib/ai-assist", () => ({
  aiComplete: vi.fn(),
  canUseAiAssist: () => false,
}));
vi.mock("@/hooks/use-compile-request", () => ({
  useCompileRequest: () => {},
}));

describe("WorkspaceLayout consolidated Activity Bar navigation", () => {
  let rafTime = 0;

  beforeEach(() => {
    localStorage.clear();
    panelState.size = 15;
    panelState.collapsed = false;
    panelState.resizeCalls = [];
    panelState.collapseCalls = 0;
    panelState.onResize = undefined;
    panelState.onCollapse = undefined;
    panelState.onExpand = undefined;

    rafTime = 0;
    vi.spyOn(performance, "now").mockImplementation(() => rafTime);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafTime += 300;
      cb(rafTime);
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
          type: "tex",
          content: "\\section{Intro}",
          isDirty: false,
        },
      ],
      folders: [],
      activeFileId: "main.tex",
      compileError: null,
    });
    useVariantsStore.setState({
      variants: [],
      ownerRoot: null,
      activeVariantId: null,
    });
    useCommentsStore.setState({ comments: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens and stays on all 7 sidebar sections in a resume space without resetting to Files and persists to localStorage", () => {
    useDocumentStore.setState({ projectRoot: "/tmp/my-resume" });
    render(<WorkspaceLayout />);

    const activityBar = screen.getByRole("toolbar", { name: "Activity Bar" });
    const tablist = within(activityBar).getByRole("tablist", {
      name: "Workspace sections",
    });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(7);
    expect(
      screen.getByRole("button", { name: "Career database" }),
    ).not.toBeNull();

    // No internal 7-section tab rail inside the sidebar
    expect(
      screen.queryByRole("tablist", { name: "Sidebar sections" }),
    ).toBeNull();

    // Click each of the 7 sections (starting with non-default ones) and verify it stays active
    for (const section of SIDEBAR_SECTIONS.slice(1)) {
      const tab = within(tablist).getByRole("tab", { name: section.label });
      fireEvent.click(tab);

      expect(tab.getAttribute("data-active")).toBe("true");
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(
        section.id,
      );

      const panel = document.getElementById(`sidebar-panel-${section.id}`);
      expect(panel).not.toBeNull();
      expect(panel?.className).not.toContain("hidden");
    }
  });

  it("hides Resume Organizer and Career database controls in non-resume spaces and falls back to Files if resume-organizer was stored", () => {
    localStorage.setItem(SIDEBAR_SECTION_STORAGE_KEY, "resume-organizer");
    render(<WorkspaceLayout />);

    const activityBar = screen.getByRole("toolbar", { name: "Activity Bar" });
    const tablist = within(activityBar).getByRole("tablist", {
      name: "Workspace sections",
    });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(6);
    expect(
      within(tablist).queryByRole("tab", { name: "Resume Organizer" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Career database" }),
    ).toBeNull();

    // Stored resume-organizer falls back cleanly to Files
    const filesTab = within(tablist).getByRole("tab", { name: "Files" });
    expect(filesTab.getAttribute("data-active")).toBe("true");
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe("files");

    // ArrowRight from Outline skips Resume Organizer and lands on BibTeX
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(
      within(tablist)
        .getByRole("tab", { name: "Outline" })
        .getAttribute("data-active"),
    ).toBe("true");
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(
      within(tablist)
        .getByRole("tab", { name: "BibTeX" })
        .getAttribute("data-active"),
    ).toBe("true");

    // Clicking BibTeX, Zotero, Comments, and Environment keeps each active
    for (const section of SIDEBAR_SECTIONS.filter(
      (s) => s.id !== "resume-organizer",
    )) {
      const tab = within(tablist).getByRole("tab", { name: section.label });
      fireEvent.click(tab);
      expect(tab.getAttribute("data-active")).toBe("true");
      expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(
        section.id,
      );
    }
  });

  it("collapses sidebar to 0px when clicking active icon and restores saved expanded width on re-expand", () => {
    render(<WorkspaceLayout />);

    const sidebarPanel = screen.getByTestId("sidebar-panel");
    expect(sidebarPanel.getAttribute("data-collapsed-size")).toBe("0");

    // Simulate user dragging sidebar to 22% width
    act(() => {
      panelState.size = 22;
      panelState.onResize?.(22);
    });

    const filesTab = screen.getByRole("tab", { name: "Files" });
    expect(filesTab.getAttribute("data-active")).toBe("true");

    // Click active Files icon -> collapses to 0
    fireEvent.click(filesTab);
    expect(filesTab.getAttribute("data-active")).toBe("false");
    expect(panelState.size).toBe(0);
    expect(panelState.collapsed).toBe(true);

    // No collapsed rail buttons exist (e.g., "Open Files")
    expect(screen.queryByRole("button", { name: "Open Files" })).toBeNull();

    // Click BibTeX while collapsed -> expands back to saved 22% width
    const bibtexTab = screen.getByRole("tab", { name: "BibTeX" });
    fireEvent.click(bibtexTab);
    expect(bibtexTab.getAttribute("data-active")).toBe("true");
    expect(panelState.size).toBe(22);
    expect(panelState.collapsed).toBe(false);
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(
      "bibliography",
    );
  });

  it("toggles Problems dock independently without changing the active sidebar section", () => {
    render(<WorkspaceLayout />);

    const outlineTab = screen.getByRole("tab", { name: "Outline" });
    fireEvent.click(outlineTab);
    expect(outlineTab.getAttribute("data-active")).toBe("true");

    const problemsButton = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });
    expect(problemsButton.getAttribute("data-active")).toBe("false");

    // Open Problems dock
    fireEvent.click(problemsButton);
    expect(problemsButton.getAttribute("data-active")).toBe("true");
    expect(problemsButton.getAttribute("aria-pressed")).toBe("true");
    expect(outlineTab.getAttribute("data-active")).toBe("true");

    // Close Problems dock via its own close button
    const closeDockBtn = screen.getByTitle("Close Problems Dock");
    fireEvent.click(closeDockBtn);
    expect(problemsButton.getAttribute("data-active")).toBe("false");
    expect(problemsButton.getAttribute("aria-pressed")).toBe("false");
    expect(outlineTab.getAttribute("data-active")).toBe("true");
  });

  it("supports arrow-key navigation in the Activity Bar and shows unread comment indicator", () => {
    useCommentsStore.setState({
      comments: [
        {
          id: "c1",
          file_path: "main.tex",
          anchor: {
            line_start: 1,
            line_end: 1,
            char_start: 0,
            char_end: 10,
            quoted_text: "\\section{I",
          },
          type: "comment",
          author: "reviewer",
          comment: "Check citation",
          proposed_replacement: null,
          status: "open",
          replies: [],
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    });

    render(<WorkspaceLayout />);

    const tablist = screen.getByRole("tablist", { name: "Workspace sections" });
    expect(screen.getByText("1 open comments")).not.toBeNull();

    // ArrowDown from Files -> Outline
    fireEvent.keyDown(tablist, { key: "ArrowDown" });
    expect(
      screen.getByRole("tab", { name: "Outline" }).getAttribute("data-active"),
    ).toBe("true");

    // End -> Environment
    fireEvent.keyDown(tablist, { key: "End" });
    expect(
      screen
        .getByRole("tab", { name: "Environment" })
        .getAttribute("data-active"),
    ).toBe("true");
  });

  it("handles OPEN_SIDEBAR_SECTION_EVENT by switching section and expanding when collapsed", () => {
    render(<WorkspaceLayout />);

    // Collapse first
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(panelState.collapsed).toBe(true);
    expect(panelState.size).toBe(0);

    // Dispatch command palette event for zotero
    act(() => {
      window.dispatchEvent(
        new CustomEvent(OPEN_SIDEBAR_SECTION_EVENT, {
          detail: { section: "zotero" },
        }),
      );
    });

    const zoteroTab = screen.getByRole("tab", { name: "Zotero" });
    expect(zoteroTab.getAttribute("data-active")).toBe("true");
    expect(panelState.collapsed).toBe(false);
    expect(panelState.size).toBe(15);
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe("zotero");
  });

  it("renders only one Settings trigger and does not retrigger storage writes on unrelated renders", () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const { rerender } = render(<WorkspaceLayout />);

    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);

    const callsAfterMount = setItemSpy.mock.calls.filter(
      ([key]) => key === SIDEBAR_SECTION_STORAGE_KEY,
    ).length;

    // Unrelated rerender should not rewrite devprism.sidebarSection
    rerender(<WorkspaceLayout />);
    const callsAfterRerender = setItemSpy.mock.calls.filter(
      ([key]) => key === SIDEBAR_SECTION_STORAGE_KEY,
    ).length;

    expect(callsAfterRerender).toBe(callsAfterMount);
  });

  it("opens sidebar sections and expands collapsed sidebar via Command Palette actions", () => {
    render(<WorkspaceLayout />);

    // Collapse sidebar first
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(panelState.collapsed).toBe(true);
    expect(panelState.size).toBe(0);

    // Open Command Palette and run "Open Comments"
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByText("Open Comments"));

    const commentsTab = screen.getByRole("tab", { name: "Comments" });
    expect(commentsTab.getAttribute("data-active")).toBe("true");
    expect(panelState.collapsed).toBe(false);
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe("comments");

    // Open Command Palette again and run "Open BibTeX"
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByText("Open BibTeX"));

    const bibtexTab = screen.getByRole("tab", { name: "BibTeX" });
    expect(bibtexTab.getAttribute("data-active")).toBe("true");
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(
      "bibliography",
    );
  });

  it("exposes main, nav, aside, and sr-only h1 landmarks and keeps main mounted when panes are hidden", () => {
    const { container } = render(<WorkspaceLayout />);

    expect(screen.getAllByRole("main")).toHaveLength(1);
    const main = screen.getByRole("main", { name: "research-paper" });
    expect(main).toBeInTheDocument();

    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent("research-paper");
    expect(headings[0]).toHaveClass("sr-only");
    expect(main.getAttribute("aria-labelledby")).toBe(headings[0]!.id);

    expect(
      screen.getByRole("navigation", { name: "Workspace navigation" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("complementary", { name: "Workspace sidebar" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Skip to workspace" }),
    ).toHaveAttribute("href", `#${main.id}`);

    // Hiding preview pane via Cmd+\ keeps <main> mounted
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.queryByTestId("artifact-preview")).toBeNull();
    expect(screen.getByTestId("latex-editor")).toBeInTheDocument();

    // Opening docked assistant does not wrap ClaudeChatDrawer in a second <aside>
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle AI Assistant" }),
    );
    const assistantPane = container.querySelector(
      '[data-workspace-pane="assistant"]',
    );
    expect(assistantPane?.tagName).toBe("DIV");
    expect(assistantPane?.closest("aside")).toBeNull();
  });

  it("renders a single main landmark and h1 in WorkspaceLoadingSkeleton when uninitialized", () => {
    useDocumentStore.setState({ initialized: false });
    render(<WorkspaceLayout />);

    expect(screen.getAllByRole("main")).toHaveLength(1);
    const main = screen.getByRole("main", { name: "Loading research-paper" });
    expect(main).toBeInTheDocument();

    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent("Loading research-paper");
    expect(headings[0]).toHaveClass("sr-only");
  });
});
