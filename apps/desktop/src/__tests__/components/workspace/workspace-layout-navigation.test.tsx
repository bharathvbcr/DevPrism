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
import { useDocumentStore } from "@/stores/document-store";
import { useCommentsStore } from "@/stores/comments-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { useVariantsStore } from "@/stores/variants-store";
import {
  getVisibleSidebarSections,
  SIDEBAR_SECTIONS,
  SIDEBAR_SECTION_STORAGE_KEY,
} from "@/components/workspace/sidebar";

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
    useSpacesStore.setState({ spaces: [] });
    useCommentsStore.setState({ comments: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens and stays on all 6 manuscript sections without showing Resume Organizer or Career database", () => {
    render(<WorkspaceLayout />);

    const activityBar = screen.getByRole("toolbar", { name: "Activity Bar" });
    const tablist = within(activityBar).getByRole("tablist", {
      name: "Workspace sections",
    });
    const tabs = within(tablist).getAllByRole("tab");
    const manuscriptSections = getVisibleSidebarSections("manuscript");
    expect(tabs).toHaveLength(6);
    expect(
      within(tablist).queryByRole("tab", { name: "Resume Organizer" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Career database" }),
    ).toBeNull();

    // No internal 7-section tab rail inside the sidebar
    expect(
      screen.queryByRole("tablist", { name: "Sidebar sections" }),
    ).toBeNull();

    // Click each of the 6 manuscript sections (starting with non-default ones) and verify it stays active
    for (const section of manuscriptSections.slice(1)) {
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

  it("shows Resume Organizer and Career database in resume spaces and switches across all 7 sections", () => {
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
    ).toBeInTheDocument();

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

  it.each([
    ["manuscript", "/tmp/neurips-paper"],
    ["statements", "/tmp/stanford-sop"],
    ["report", "/tmp/q3-report"],
    ["general", "/tmp/scratch-notes"],
  ] as const)("hides Resume Organizer and Career database in %s spaces", (_kind, projectRoot) => {
    useDocumentStore.setState({ projectRoot });

    render(<WorkspaceLayout />);

    expect(screen.queryByRole("tab", { name: "Resume Organizer" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Career database" }),
    ).toBeNull();
    expect(
      document.getElementById("sidebar-panel-resume-organizer"),
    ).toBeNull();
  });

  it("falls back to Files when switching from a resume space with Resume Organizer active to a manuscript space", () => {
    useDocumentStore.setState({ projectRoot: "/tmp/my-resume" });

    render(<WorkspaceLayout />);

    const resumeTab = screen.getByRole("tab", { name: "Resume Organizer" });
    fireEvent.click(resumeTab);
    expect(resumeTab.getAttribute("data-active")).toBe("true");
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(
      "resume-organizer",
    );

    // Switch to a manuscript project
    act(() => {
      useDocumentStore.setState({ projectRoot: "/tmp/research-paper" });
    });

    expect(screen.queryByRole("tab", { name: "Resume Organizer" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Career database" }),
    ).toBeNull();
    const filesTab = screen.getByRole("tab", { name: "Files" });
    expect(filesTab.getAttribute("data-active")).toBe("true");
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe("files");
  });

  it("ignores stale resume-organizer in localStorage when mounting in a manuscript space", () => {
    localStorage.setItem(SIDEBAR_SECTION_STORAGE_KEY, "resume-organizer");
    useDocumentStore.setState({ projectRoot: "/tmp/research-paper" });

    render(<WorkspaceLayout />);

    const filesTab = screen.getByRole("tab", { name: "Files" });
    expect(filesTab.getAttribute("data-active")).toBe("true");
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe("files");
    const filesPanel = document.getElementById("sidebar-panel-files");
    expect(filesPanel?.className).not.toContain("hidden");

    // ArrowRight from Outline skips Resume Organizer and lands on BibTeX
    const tablist = screen.getByRole("tablist", { name: "Workspace sections" });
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

  it("opens panels via Command Palette, expands collapsed sidebar, and gates Open Resume Organizer by space", () => {
    render(<WorkspaceLayout />);

    // Collapse first
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(panelState.collapsed).toBe(true);
    expect(panelState.size).toBe(0);

    // Open Command Palette via Cmd+K in manuscript space
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.queryByText("Open Resume Organizer")).toBeNull();

    // Run "Open BibTeX" from Command Palette -> dispatches OPEN_SIDEBAR_SECTION_EVENT, expands sidebar
    fireEvent.click(screen.getByText("Open BibTeX"));

    const bibtexTab = screen.getByRole("tab", { name: "BibTeX" });
    expect(bibtexTab.getAttribute("data-active")).toBe("true");
    expect(panelState.collapsed).toBe(false);
    expect(panelState.size).toBe(15);
    expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(
      "bibliography",
    );

    // Run "Open Zotero" from Command Palette
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByText("Open Zotero"));
    expect(
      screen.getByRole("tab", { name: "Zotero" }).getAttribute("data-active"),
    ).toBe("true");

    // Switch to resume space -> Command Palette exposes "Open Resume Organizer"
    act(() => {
      useDocumentStore.setState({ projectRoot: "/tmp/my-resume" });
    });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByText("Open Resume Organizer"));
    expect(
      screen
        .getByRole("tab", { name: "Resume Organizer" })
        .getAttribute("data-active"),
    ).toBe("true");
  });

  it("preserves the / shortcut to open Files and focus the file filter", () => {
    render(<WorkspaceLayout />);

    // Switch away from Files
    fireEvent.click(screen.getByRole("tab", { name: "BibTeX" }));
    expect(
      screen.getByRole("tab", { name: "BibTeX" }).getAttribute("data-active"),
    ).toBe("true");

    // Press "/" outside any text input
    fireEvent.keyDown(window, { key: "/" });

    expect(
      screen.getByRole("tab", { name: "Files" }).getAttribute("data-active"),
    ).toBe("true");
    const filterInput = screen.getByLabelText("Filter files");
    expect(document.activeElement).toBe(filterInput);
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
});
