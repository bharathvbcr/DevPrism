import React, { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { OPEN_SIDEBAR_SECTION_EVENT } from "@/components/command-palette";
import { useDocumentStore } from "@/stores/document-store";
import { useWorkspaceNavigationStore } from "@/stores/workspace-navigation-store";

// Track imperative panel calls on the sidebar Panel.
let panelSize = 18;
let panelCollapsed = false;
const panelResizeCalls: number[] = [];
const panelCollapseCalls: number[] = [];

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
        collapsedSize,
        collapsible,
      }: {
        children: React.ReactNode;
        className?: string;
        collapsedSize?: number;
        collapsible?: boolean;
      },
      ref: React.ForwardedRef<{
        getSize: () => number;
        resize: (size: number) => void;
        collapse: () => void;
        expand: () => void;
        isCollapsed: () => boolean;
      }>,
    ) => {
      useImperativeHandle(
        ref,
        () => ({
          getSize: () => panelSize,
          resize: (size: number) => {
            if (collapsible) {
              panelSize = size;
              panelCollapsed = size === 0;
              panelResizeCalls.push(size);
            }
          },
          collapse: () => {
            if (collapsible) {
              panelSize = 0;
              panelCollapsed = true;
              panelCollapseCalls.push(0);
            }
          },
          expand: () => {
            if (collapsible) {
              panelCollapsed = false;
            }
          },
          isCollapsed: () => panelCollapsed,
        }),
        [collapsible],
      );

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

  const PanelResizeHandle = ({ className }: { className?: string }) => (
    <div data-testid="resize-handle" className={className} />
  );

  return { PanelGroup, Panel, PanelResizeHandle };
});

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "1.4.0"),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  })),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => null),
}));

vi.mock("@/hooks/use-compile-request", () => ({
  useCompileRequest: () => {},
}));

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

vi.mock("@/components/command-palette", () => ({
  CommandPalette: () => null,
  OPEN_SIDEBAR_SECTION_EVENT: "devprism:open-sidebar-section",
}));

vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: () => <div data-testid="claude-chat-drawer" />,
}));

vi.mock("@/components/workspace/space-features-bar", () => ({
  SpaceFeaturesBar: () => null,
}));

vi.mock("@/components/workspace/outline-panel", () => ({
  OutlinePanel: () => <div data-testid="outline-panel" />,
}));

vi.mock("@/components/workspace/resume-organizer", () => ({
  ResumeOrganizerPanel: () => <div data-testid="resume-organizer-panel" />,
}));

vi.mock("@/components/workspace/bibliography-panel", () => ({
  BibliographyPanel: () => <div data-testid="bibliography-panel" />,
  BibliographyHeader: () => <span>BibTeX</span>,
}));

vi.mock("@/components/workspace/zotero-panel", () => ({
  ZoteroPanel: () => <div data-testid="zotero-panel" />,
  ZoteroHeader: () => <span>Zotero</span>,
}));

vi.mock("@/components/workspace/comments-panel", () => ({
  CommentsPanel: () => <div data-testid="comments-panel" />,
  CommentsHeader: () => <span>Comments</span>,
}));

vi.mock("@/components/uv-setup", () => ({
  UvSetupDialog: () => null,
}));

describe("WorkspaceLayout navigation synchronization", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    panelSize = 18;
    panelCollapsed = false;
    panelResizeCalls.length = 0;
    panelCollapseCalls.length = 0;

    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/projects/paper",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/projects/paper/main.tex",
          content: "\\documentclass{article}",
          type: "tex",
          isDirty: false,
        },
      ],
      folders: [],
      activeFileId: "main.tex",
      compileError: null,
    });

    useWorkspaceNavigationStore.setState({
      activeSection: "files",
      lastSecondarySection: "bibliography",
      sidebarCollapsed: false,
      problemsDockOpen: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps BibTeX, Zotero, Comments, and Environment active without snapping back to Files", () => {
    render(<WorkspaceLayout />);

    const secondaryTabs = [
      { label: "BibTeX", section: "bibliography" },
      { label: "Zotero", section: "zotero" },
      { label: "Comments", section: "comments" },
      { label: "Environment", section: "environment" },
    ] as const;

    const filesActivityBtn = screen.getByRole("button", {
      name: "Files Explorer",
    });
    const moreActivityBtn = screen.getByRole("button", {
      name: "More sections",
    });

    for (const { label, section } of secondaryTabs) {
      const tab = screen.getByRole("tab", { name: label });
      fireEvent.click(tab);

      expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
        section,
      );
      expect(tab).toHaveAttribute("aria-selected", "true");
      expect(filesActivityBtn).toHaveAttribute("data-active", "false");
      expect(moreActivityBtn).toHaveAttribute("data-active", "true");
      expect(moreActivityBtn).toHaveAttribute(
        "title",
        `More sections (${label})`,
      );
    }
  });

  it("collapses sidebar panel to 0px without a duplicate collapsed rail and restores saved width on expand", () => {
    render(<WorkspaceLayout />);

    const sidebarPanel = screen.getByTestId("sidebar-panel");
    expect(sidebarPanel).toHaveAttribute("data-collapsed-size", "0");

    // Clicking the active Files Explorer icon collapses the sidebar to 0.
    const filesBtn = screen.getByRole("button", { name: "Files Explorer" });
    fireEvent.click(filesBtn);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(true);
    expect(panelSize).toBe(0);
    expect(filesBtn).toHaveAttribute("data-active", "false");
    // No redundant collapsed rail buttons ("Open Files", "Open BibTeX", etc.)
    expect(
      screen.queryByRole("button", { name: "Open BibTeX" }),
    ).not.toBeInTheDocument();

    // Clicking Document Outline re-expands smoothly to the saved width (18).
    const outlineBtn = screen.getByRole("button", { name: "Document Outline" });
    fireEvent.click(outlineBtn);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(false);
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "outline",
    );
    expect(panelSize).toBe(18);
    expect(outlineBtn).toHaveAttribute("data-active", "true");
  });

  it("expands to the active secondary section when clicking More sections from collapsed state", () => {
    render(<WorkspaceLayout />);

    // Select Zotero, then collapse via More sections.
    fireEvent.click(screen.getByRole("tab", { name: "Zotero" }));
    const moreBtn = screen.getByRole("button", { name: "More sections" });
    expect(moreBtn).toHaveAttribute("data-active", "true");

    fireEvent.click(moreBtn);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(true);
    expect(panelSize).toBe(0);

    // Click More sections again to restore Zotero at saved width.
    fireEvent.click(moreBtn);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(false);
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe("zotero");
    expect(panelSize).toBe(18);
    expect(moreBtn).toHaveAttribute("data-active", "true");
  });

  it("toggles ProblemsDock independently without changing activeSection", () => {
    render(<WorkspaceLayout />);

    fireEvent.click(screen.getByRole("tab", { name: "BibTeX" }));
    const problemsBtn = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });

    fireEvent.click(problemsBtn);
    expect(useWorkspaceNavigationStore.getState().problemsDockOpen).toBe(true);
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "bibliography",
    );
    expect(problemsBtn).toHaveAttribute("data-active", "true");

    fireEvent.click(problemsBtn);
    expect(useWorkspaceNavigationStore.getState().problemsDockOpen).toBe(false);
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "bibliography",
    );
    expect(problemsBtn).toHaveAttribute("data-active", "false");
  });

  it("handles OPEN_SIDEBAR_SECTION_EVENT by updating the store and expanding the sidebar", () => {
    render(<WorkspaceLayout />);

    // Collapse first
    fireEvent.click(screen.getByRole("button", { name: "Files Explorer" }));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(true);

    act(() => {
      window.dispatchEvent(
        new CustomEvent(OPEN_SIDEBAR_SECTION_EVENT, {
          detail: { section: "environment" },
        }),
      );
      vi.advanceTimersByTime(400);
    });

    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "environment",
    );
    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(false);
    expect(panelSize).toBe(18);
  });

  it("renders only one Settings button in the workspace chrome", () => {
    render(<WorkspaceLayout />);
    const settingsButtons = screen.getAllByRole("button", { name: "Settings" });
    expect(settingsButtons).toHaveLength(1);
  });
});
