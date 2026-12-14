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
import { useEditorViewModeStore } from "@/stores/editor-view-mode-store";
import { usePreviewStore } from "@/stores/preview-store";
import { CHAT_DRAWER_OPEN_EVENT } from "@/lib/chat-drawer-events";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("1.4.0"),
}));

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
      }: {
        children: React.ReactNode;
        className?: string;
      },
      ref,
    ) => {
      useImperativeHandle(ref, () => ({
        getSize: () => 25,
        resize: () => {},
        collapse: () => {},
        expand: () => {},
        isCollapsed: () => false,
        isExpanded: () => true,
        getId: () => "panel",
      }));
      return <div className={className}>{children}</div>;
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

const crashFlags = {
  sidebar: false,
  latexEditor: false,
  richEditor: false,
  assistant: false,
  preview: false,
};

vi.mock("@/components/workspace/sidebar", async () => {
  const actual = await vi.importActual<
    typeof import("@/components/workspace/sidebar")
  >("@/components/workspace/sidebar");
  return {
    ...actual,
    Sidebar: ({ section }: { section: string }) => {
      if (crashFlags.sidebar) {
        throw new Error("Sidebar render failure");
      }
      return <div data-testid="mock-sidebar">Sidebar ({section})</div>;
    },
  };
});

vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="mock-tab-strip" />,
}));

vi.mock("@/components/workspace/problems-dock", () => ({
  ProblemsDock: () => <div data-testid="mock-problems-dock" />,
}));

vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => {
    if (crashFlags.latexEditor) {
      throw new Error("LatexEditor render failure");
    }
    return <div data-testid="mock-latex-editor">Source Editor</div>;
  },
}));

vi.mock("@/components/workspace/editor/rich/rich-latex-editor", () => ({
  RichLatexEditor: () => {
    if (crashFlags.richEditor) {
      throw new Error("RichLatexEditor render failure");
    }
    return <div data-testid="mock-rich-editor">Rich Editor</div>;
  },
}));

vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: () => {
    if (crashFlags.assistant) {
      throw new Error("Assistant render failure");
    }
    return <div data-testid="mock-assistant">Assistant Drawer</div>;
  },
}));

vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => {
    if (crashFlags.preview) {
      throw new Error("Preview render failure");
    }
    return <div data-testid="mock-preview">Artifact Preview</div>;
  },
}));

vi.mock("@/components/command-palette", () => ({
  CommandPalette: () => null,
  OPEN_SIDEBAR_SECTION_EVENT: "open-sidebar-section",
}));

vi.mock("@/hooks/use-compile-request", () => ({
  useCompileRequest: () => {},
}));

vi.mock("@/hooks/use-space-features", () => ({
  useSpaceFeatures: () => ({ kind: "general" }),
}));

describe("WorkspaceLayout pane isolation", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    crashFlags.sidebar = false;
    crashFlags.latexEditor = false;
    crashFlags.richEditor = false;
    crashFlags.assistant = false;
    crashFlags.preview = false;

    usePreviewStore.setState({ visible: true });
    useEditorViewModeStore.setState({ mode: "source" });
    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/mock/project",
      activeFileId: "file-1",
      files: [
        {
          id: "file-1",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/project/main.tex",
          type: "tex",
          isDirty: false,
          content: "\\documentclass{article}",
        },
        {
          id: "file-2",
          name: "chapter.tex",
          relativePath: "chapter.tex",
          absolutePath: "/mock/project/chapter.tex",
          type: "tex",
          isDirty: false,
          content: "\\section{Intro}",
        },
      ],
      compileError: null,
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    cleanup();
  });

  it("isolates a Sidebar crash while keeping editor and preview mounted, and recovers on Retry pane", () => {
    crashFlags.sidebar = true;

    render(<WorkspaceLayout />);

    const sidebarPane = document.querySelector(
      '[data-workspace-pane="sidebar"]',
    ) as HTMLElement;
    expect(
      within(sidebarPane).getByText("Sidebar couldn't load"),
    ).toBeInTheDocument();

    // Other panes remain healthy
    expect(screen.getByTestId("mock-latex-editor")).toBeInTheDocument();
    expect(screen.getByTestId("mock-preview")).toBeInTheDocument();

    // Recover via Retry pane
    crashFlags.sidebar = false;
    fireEvent.click(
      within(sidebarPane).getByRole("button", { name: /Retry pane/i }),
    );
    expect(screen.getByTestId("mock-sidebar")).toBeInTheDocument();
  });

  it("isolates an Assistant crash and offers Close assistant", () => {
    crashFlags.assistant = true;

    render(<WorkspaceLayout />);
    act(() => {
      window.dispatchEvent(new Event(CHAT_DRAWER_OPEN_EVENT));
    });

    const assistantPane = document.querySelector(
      '[data-workspace-pane="assistant"]',
    ) as HTMLElement;
    expect(
      within(assistantPane).getByText("Assistant couldn't load"),
    ).toBeInTheDocument();

    // Other panes remain mounted
    expect(screen.getByTestId("mock-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("mock-latex-editor")).toBeInTheDocument();
    expect(screen.getByTestId("mock-preview")).toBeInTheDocument();

    // Clicking Close assistant closes the assistant pane
    fireEvent.click(
      within(assistantPane).getByRole("button", { name: /Close assistant/i }),
    );
    expect(
      document.querySelector('[data-workspace-pane="assistant"]'),
    ).toBeNull();
  });

  it("isolates a RichLatexEditor crash and offers Switch to source editor", () => {
    useEditorViewModeStore.setState({ mode: "rich" });
    crashFlags.richEditor = true;

    render(<WorkspaceLayout />);

    const editorPane = document.querySelector(
      '[data-workspace-pane="editor"]',
    ) as HTMLElement;
    expect(
      within(editorPane).getByText("Editor couldn't load"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("mock-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("mock-preview")).toBeInTheDocument();

    fireEvent.click(
      within(editorPane).getByRole("button", {
        name: /Switch to source editor/i,
      }),
    );

    expect(useEditorViewModeStore.getState().mode).toBe("source");
    expect(screen.getByTestId("mock-latex-editor")).toBeInTheDocument();
  });

  it("isolates a Preview crash and auto-resets when activeFileId changes", () => {
    crashFlags.preview = true;

    render(<WorkspaceLayout />);

    const previewPane = document.querySelector(
      '[data-workspace-pane="preview"]',
    ) as HTMLElement;
    expect(
      within(previewPane).getByText("Preview couldn't load"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("mock-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("mock-latex-editor")).toBeInTheDocument();

    // Switching activeFileId clears the preview boundary automatically
    crashFlags.preview = false;
    act(() => {
      useDocumentStore.setState({ activeFileId: "file-2" });
    });

    expect(screen.getByTestId("mock-preview")).toBeInTheDocument();
  });
});
