import { Text } from "@codemirror/state";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mapCompileDiagnosticToCM } from "@/components/workspace/editor/compile-diagnostics-linter";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import {
  computeDocumentOffset,
  jumpToDiagnostic,
} from "@/lib/jump-to-diagnostic";
import { useDiagnosticsStore } from "@/stores/diagnostics-store";
import { clearPdfBytesCache, useDocumentStore } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useSettingsStore } from "@/stores/settings-store";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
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

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: ({ rootFileId }: { rootFileId: string }) => (
    <div data-testid="mocked-pdf-viewer-canvas" data-root-id={rootFileId} />
  ),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getOrOpenDocument: vi.fn(),
}));

describe("Unified Diagnostics UI, Jump Navigation, and CodeMirror Mapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    useDiagnosticsStore.getState().clearAll();
    useEditorTabsStore.getState().resetTabs();
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: true,
      pdfDarkMode: false,
      aiCompileAssist: false,
      nativeAgentEnabled: false,
      compileRootByProject: {},
    });

    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/proj/main.tex",
          type: "tex",
          isDirty: false,
          content:
            "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}",
        },
        {
          id: "chapters/intro.tex",
          name: "intro.tex",
          relativePath: "chapters/intro.tex",
          absolutePath: "/proj/chapters/intro.tex",
          type: "tex",
          isDirty: false,
          content: "First line\nSecond line\n  \\badcmd here\nFourth line",
        },
      ],
      compileError: null,
      compileErrorCache: new Map(),
      isCompiling: false,
      pdfRevision: 0,
      jumpToPosition: null,
    });
  });

  it("computeDocumentOffset clamps out-of-range lines and columns safely", () => {
    const content = "abc\ndefg\nhi";
    expect(computeDocumentOffset(content, 1, 1)).toBe(0);
    expect(computeDocumentOffset(content, 2, 3)).toBe(6); // 'f' in "defg"
    expect(computeDocumentOffset(content, 999, 999)).toBe(content.length);
    expect(computeDocumentOffset(content, -5, -2)).toBe(0);
    expect(computeDocumentOffset("", 10, 5)).toBe(0);
  });

  it("ProblemsDock displays unified diagnostics and jumps to closed/inactive files on click", () => {
    useDiagnosticsStore.getState().setRootDiagnostics("main.tex", [
      {
        file: "chapters/intro.tex",
        line: 3,
        column: 3,
        severity: "error",
        message: "Undefined control sequence",
        source: "latex",
      },
      {
        file: "main.tex",
        line: 2,
        column: 1,
        severity: "warning",
        message: "Overfull hbox",
        source: "latex",
      },
    ]);

    render(<ProblemsDock isOpen={true} onToggle={() => {}} />);

    expect(screen.getByText("Errors (1)")).toBeInTheDocument();
    expect(screen.getByText("Warnings (1)")).toBeInTheDocument();
    expect(screen.getByText("chapters/intro.tex")).toBeInTheDocument();
    expect(screen.getByText("[3:3]")).toBeInTheDocument();

    // Click the row for the inactive/closed file chapters/intro.tex
    fireEvent.click(screen.getByText("Undefined control sequence"));

    expect(useDocumentStore.getState().activeFileId).toBe("chapters/intro.tex");
    const expectedOffset = computeDocumentOffset(
      "First line\nSecond line\n  \\badcmd here\nFourth line",
      3,
      3,
    );
    expect(useDocumentStore.getState().jumpToPosition).toBe(expectedOffset);
    expect(
      useEditorTabsStore
        .getState()
        .tabs.some((t) => t.path === "chapters/intro.tex"),
    ).toBe(true);
  });

  it("PdfPreview renders clickable diagnostic rows in empty-PDF and stale-PDF states", () => {
    useDiagnosticsStore.getState().setRootDiagnostics("main.tex", [
      {
        file: "chapters/intro.tex",
        line: 3,
        column: 3,
        severity: "error",
        message: "Undefined control sequence",
        source: "latex",
      },
    ]);
    useDocumentStore.setState({
      compileError: "! Undefined control sequence.\n./chapters/intro.tex:3:",
    });

    // Empty-PDF error screen
    const { rerender } = render(<PdfPreview />);
    expect(screen.getByText("chapters/intro.tex:3")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Undefined control sequence"));
    expect(useDocumentStore.getState().activeFileId).toBe("chapters/intro.tex");

    // Reset active file and switch to stale-PDF overlay
    useDocumentStore.setState({
      activeFileId: "main.tex",
      jumpToPosition: null,
    });
    useDocumentStore
      .getState()
      .setPdfData(new Uint8Array([0x25, 0x50, 0x44, 0x46]), "main.tex");
    useDocumentStore.setState({
      compileError: "! Undefined control sequence.\n./chapters/intro.tex:3:",
    });

    rerender(<PdfPreview />);
    const overlay = screen.getByTestId("stale-pdf-compile-error-overlay");
    expect(overlay).toHaveTextContent("chapters/intro.tex:3");
    fireEvent.click(screen.getByText("Undefined control sequence"));
    expect(useDocumentStore.getState().activeFileId).toBe("chapters/intro.tex");
  });

  it("mapCompileDiagnosticToCM maps LaTeX and Typst diagnostics with safe bounds clamping and hover action", () => {
    const doc = Text.of(["First line", "  \\badcmd here", "Last line"]);

    const latexCm = mapCompileDiagnosticToCM(
      {
        id: "d1",
        rootId: "main.tex",
        file: "main.tex",
        line: 2,
        column: null,
        severity: "error",
        message: "Undefined control sequence",
        source: "latex",
        hints: [],
      },
      doc,
      "main.tex",
    );

    expect(latexCm.severity).toBe("error");
    expect(latexCm.source).toBe("latex");
    expect(latexCm.from).toBe(doc.line(2).from + 2);
    expect(latexCm.to).toBe(doc.line(2).to);
    expect(latexCm.actions?.length).toBe(1);

    // Out-of-range line/column on empty doc must never throw
    const emptyDoc = Text.of([""]);
    const clampedCm = mapCompileDiagnosticToCM(
      {
        id: "d2",
        rootId: "main.typ",
        file: "main.typ",
        line: 999,
        column: 500,
        severity: "warning",
        message: "Unused variable",
        source: "typst",
        hints: ["remove it"],
      },
      emptyDoc,
      "main.typ",
    );

    expect(clampedCm.from).toBe(0);
    expect(clampedCm.to).toBe(0);
    expect(clampedCm.severity).toBe("warning");
    expect(clampedCm.message).toContain("Hint: remove it");
  });

  it("jumpToDiagnostic returns true and normalizes leading ./ paths", () => {
    const jumped = jumpToDiagnostic({
      file: "./chapters/intro.tex",
      line: 2,
      column: 1,
    });
    expect(jumped).toBe(true);
    expect(useDocumentStore.getState().activeFileId).toBe("chapters/intro.tex");
    expect(useDocumentStore.getState().jumpToPosition).toBe(11);
  });
});
