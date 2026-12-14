import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditorToolbar } from "@/components/workspace/editor/editor-toolbar";
import { useDocumentStore } from "@/stores/document-store";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock("@/lib/forward-sync", () => ({
  triggerForwardSync: vi.fn(async () => true),
}));

describe("EditorToolbar forward-sync button visibility", () => {
  const editorView = { current: null };

  beforeEach(() => {
    useDocumentStore.setState({
      projectRoot: "/mock/project",
      activeFileId: "main.typ",
      files: [
        {
          id: "main.typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/mock/project/main.typ",
          type: "typst",
          isDirty: false,
          content: "= Hello\n",
        },
      ],
    });
  });

  it("renders the Show cursor in PDF button for Typst files while hiding the LaTeX rich editor toggle", () => {
    render(
      <TooltipProvider>
        <EditorToolbar editorView={editorView} fileType="typst" />
      </TooltipProvider>,
    );

    expect(
      screen.getByRole("button", { name: /Show cursor in PDF/i }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Rich editor/i })).toBeNull();
  });

  it("renders the Show cursor in PDF button for LaTeX files", () => {
    render(
      <TooltipProvider>
        <EditorToolbar editorView={editorView} fileType="tex" />
      </TooltipProvider>,
    );

    expect(
      screen.getByRole("button", { name: /Show cursor in PDF/i }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Rich editor/i })).toBeTruthy();
  });

  it("hides the Show cursor in PDF button for image files", () => {
    render(
      <TooltipProvider>
        <EditorToolbar editorView={editorView} fileType="image" />
      </TooltipProvider>,
    );

    expect(
      screen.queryByRole("button", { name: /Show cursor in PDF/i }),
    ).toBeNull();
  });
});
