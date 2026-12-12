import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { CHAT_DRAWER_OPEN_EVENT } from "@/lib/chat-drawer-events";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

// Lightweight child stubs for WorkspaceLayout so we can assert all 3 resize handles cleanly
vi.mock("@/components/workspace/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/workspace/sidebar")>()),
  Sidebar: () => <div data-testid="mock-sidebar" />,
}));
vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="mock-tabs" />,
}));
vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => <div data-testid="mock-latex-editor" />,
}));
vi.mock("@/components/workspace/editor/rich-latex-editor", () => ({
  RichLatexEditor: () => <div data-testid="mock-rich-editor" />,
}));
vi.mock("@/components/workspace/problems-dock", () => ({
  ProblemsDock: () => null,
}));
vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: () => <div data-testid="mock-assistant" />,
}));
vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => <div data-testid="mock-preview" />,
}));
vi.mock("@/components/workspace/command-palette", () => ({
  CommandPalette: () => null,
}));
vi.mock("@/components/workspace/workspace-header", () => ({
  WorkspaceHeader: () => <div data-testid="mock-header" />,
}));
vi.mock("@/components/workspace/panel-resize-handle", () => ({
  WorkspacePanelResizeHandle: ({
    "aria-label": ariaLabel,
  }: {
    "aria-label"?: string;
    onReset?: () => void;
  }) => <div role="separator" aria-label={ariaLabel} />,
}));

import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { TooltipProvider } from "@/components/ui/tooltip";
import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import { useDocumentStore } from "@/stores/document-store";

describe("WorkspaceLayout Resize Handles Accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    documentBufferRegistry.clear();
    documentBufferRegistry.loadBuffer(
      "main.tex",
      "\\documentclass{article}\\begin{document}Hi\\end{document}",
    );
    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/mock/project",
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/project/main.tex",
          type: "tex",
        },
      ],
    });
  });

  it("provides descriptive aria-label attributes for all 3 WorkspacePanelResizeHandle instances", () => {
    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    act(() => {
      window.dispatchEvent(new Event(CHAT_DRAWER_OPEN_EVENT));
    });

    expect(
      screen.getByRole("separator", { name: "Resize sidebar" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("separator", { name: "Resize assistant panel" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("separator", { name: "Resize editor and preview" }),
    ).toBeInTheDocument();
  });
});
