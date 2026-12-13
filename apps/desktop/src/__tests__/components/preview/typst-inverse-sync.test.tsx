import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import type { PdfTextSelection } from "@/components/workspace/preview/pdf-viewer";
import { clearPdfBytesCache, useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

const invokeMock = vi.fn();

const viewerPropsStore: {
  latest: {
    onSynctexClick?: (page: number, x: number, y: number) => void;
    onTextSelect?: (selection: PdfTextSelection | null) => void;
  } | null;
} = { latest: null };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  exists: vi.fn(async () => true),
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: vi.fn(() => false),
  explainCompileErrorsStream: vi.fn(),
  summarizeSection: vi.fn(async () => ""),
}));

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: (props: {
    rootFileId: string;
    onSynctexClick?: (page: number, x: number, y: number) => void;
    onTextSelect?: (selection: PdfTextSelection | null) => void;
  }) => {
    viewerPropsStore.latest = props;
    return (
      <div data-testid="mocked-pdf-viewer" data-root-id={props.rootFileId} />
    );
  },
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
    getPageText: vi.fn(async () => ({ blocks: [] })),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getOrOpenDocument: vi.fn(async () => ({
    docId: 1,
    pageSizes: [[612, 792]],
  })),
}));

const DUMMY_PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe("PdfPreview Typst inverse sync wiring", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    invokeMock.mockReset();
    clearPdfBytesCache();
    viewerPropsStore.latest = null;
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: false,
      pdfDarkMode: false,
      aiCompileAssist: false,
      aiSummarize: false,
      aiVisionCaption: false,
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("invokes typst_sync_inverse on PDF click and text selection for Typst roots", async () => {
    const jumpSpy = vi.fn();
    useDocumentStore.setState({
      projectRoot: "/mock/typst-project",
      activeFileId: "main.typ",
      files: [
        {
          id: "main.typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/mock/typst-project/main.typ",
          type: "typst",
          isDirty: false,
          content: "= Heading\nSecond line content\n",
        },
      ],
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
      requestJumpToPosition: jumpSpy,
    });
    useDocumentStore.getState().setPdfData(DUMMY_PDF, "main.typ");

    invokeMock.mockResolvedValue({
      file: "main.typ",
      line: 2,
      column: 3,
    });

    render(<PdfPreview />);

    expect(viewerPropsStore.latest?.onSynctexClick).toBeTypeOf("function");

    await act(async () => {
      await viewerPropsStore.latest?.onSynctexClick?.(1, 100.5, 92.25);
    });

    expect(invokeMock).toHaveBeenCalledWith("typst_sync_inverse", {
      projectDir: "/mock/typst-project",
      mainFile: "main.typ",
      page: 1,
      x: 100.5,
      y: 92.25,
    });
    expect(jumpSpy).toHaveBeenCalledWith("= Heading\n".length + 3);

    invokeMock.mockClear();
    invokeMock.mockResolvedValue({
      file: "main.typ",
      line: 1,
      column: 1,
    });

    act(() => {
      viewerPropsStore.latest?.onTextSelect?.({
        text: "Heading",
        pageNumber: 1,
        position: { top: 100, left: 80 },
        pdfX: 72,
        pdfY: 75,
        quads: [],
      });
    });

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("typst_sync_inverse", {
        projectDir: "/mock/typst-project",
        mainFile: "main.typ",
        page: 1,
        x: 72,
        y: 75,
      });
    });
  });

  it("keeps invoking synctex_edit on PDF click for LaTeX roots", async () => {
    useDocumentStore.setState({
      projectRoot: "/mock/latex-project",
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/latex-project/main.tex",
          type: "tex",
          isDirty: false,
          content:
            "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}",
        },
      ],
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
    });
    useDocumentStore.getState().setPdfData(DUMMY_PDF, "main.tex");

    invokeMock.mockResolvedValue({
      file: "main.tex",
      line: 3,
      column: 0,
    });

    render(<PdfPreview />);

    await act(async () => {
      await viewerPropsStore.latest?.onSynctexClick?.(1, 80, 120);
    });

    expect(invokeMock).toHaveBeenCalledWith("synctex_edit", {
      projectDir: "/mock/latex-project",
      page: 1,
      x: 80,
      y: 120,
    });
    expect(invokeMock).not.toHaveBeenCalledWith(
      "typst_sync_inverse",
      expect.anything(),
    );
  });
});
