import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import { render, screen, fireEvent, act } from "@testing-library/react";

const forceLintingMock = vi.fn();

vi.mock("@codemirror/lint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codemirror/lint")>();
  return {
    ...actual,
    forceLinting: (...args: unknown[]) => forceLintingMock(...args),
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "count_project_context") return 0;
    if (cmd === "detect_editors") return [];
    return null;
  }),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "1.4.0"),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  })),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  exists: vi.fn(async () => true),
  readFile: vi.fn(async () => new Uint8Array()),
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: ({ rootFileId }: { rootFileId: string }) => (
    <div data-testid="mocked-pdf-viewer-canvas" data-root-id={rootFileId}>
      Mocked PDF Canvas
    </div>
  ),
  clearScrollPositionCache: vi.fn(),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
  })),
  resetMupdfClient: vi.fn(),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getOrOpenDocument: vi.fn(),
  clearDocCache: vi.fn(async () => {}),
}));

import { jumpToFileLine } from "@/lib/editor/jump-to-file-line";
import {
  clearTypstDiagnostics,
  getAllTypstDiagnostics,
  setTypstDiagnostics,
} from "@/lib/typst-diagnostics";
import { useDocumentStore, clearPdfBytesCache } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useSettingsStore } from "@/stores/settings-store";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { LatexEditor } from "@/components/workspace/editor/latex-editor";
import { TooltipProvider } from "@/components/ui/tooltip";

const SAMPLE_TEX_CONTENTS: Record<string, string> = {
  main_tex: [
    "\\documentclass{article}",
    "\\begin{document}",
    "Hello",
    "\\badcommand",
    "\\end{document}",
  ].join("\n"),
  chapter_tex: ["Line 1", "Line 2", "Line 3", "Line 4 error here"].join("\n"),
};

const SAMPLE_TEX_FILES = [
  {
    id: "main_tex",
    name: "main.tex",
    relativePath: "main.tex",
    absolutePath: "/proj/main.tex",
    type: "tex" as const,
  },
  {
    id: "chapter_tex",
    name: "intro.tex",
    relativePath: "chapters/intro.tex",
    absolutePath: "/proj/chapters/intro.tex",
    type: "tex" as const,
  },
];

describe("Diagnostics wiring (Typst registry & LaTeX parser)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTypstDiagnostics();
    clearPdfBytesCache();
    documentBufferRegistry.clear();
    for (const [id, content] of Object.entries(SAMPLE_TEX_CONTENTS)) {
      documentBufferRegistry.loadBuffer(id, content);
    }
    useEditorTabsStore.getState().resetTabs();
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: false,
      pdfDarkMode: false,
      aiCompileAssist: false,
      agentBackend: "claude-code",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      initialized: true,
      activeFileId: "main_tex",
      files: SAMPLE_TEX_FILES,
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
      jumpToPosition: null,
    });
  });

  afterEach(() => {
    clearTypstDiagnostics();
  });

  it("jumpToFileLine opens target tab, activates file, and computes exact offset", () => {
    jumpToFileLine("./chapters/intro.tex", 4, 6);

    const doc = useDocumentStore.getState();
    const tabs = useEditorTabsStore.getState();

    expect(doc.activeFileId).toBe("chapter_tex");
    expect(tabs.tabs.some((t) => t.path === "chapters/intro.tex")).toBe(true);
    // "Line 1\nLine 2\nLine 3\n" = 7 + 7 + 7 = 21, plus column 6 (offset 5) = 26
    expect(doc.jumpToPosition).toBe(26);
  });

  it("closeProject clears typstDiagnosticsRegistry", () => {
    setTypstDiagnostics("main.typ", [
      {
        severity: "error",
        message: "unknown variable",
        file: "main.typ",
        line: 3,
        column: 1,
        hints: [],
      },
    ]);
    expect(getAllTypstDiagnostics()).toHaveLength(1);

    useDocumentStore.getState().closeProject();

    expect(getAllTypstDiagnostics()).toHaveLength(0);
  });

  it("ProblemsDock parses LaTeX errors and jumps to parsed file and line on click", () => {
    useDocumentStore.setState({
      compileError: [
        "! Undefined control sequence.",
        "./chapters/intro.tex:4: \\badcmd",
        "! Missing $ inserted.",
        "l.3 $x",
      ].join("\n"),
    });

    render(<ProblemsDock isOpen={true} onToggle={() => {}} />);

    expect(screen.getByText("Undefined control sequence.")).toBeInTheDocument();
    expect(screen.getByText("Missing $ inserted.")).toBeInTheDocument();
    expect(screen.getByText("[4:1]")).toBeInTheDocument();
    expect(screen.getByText("[3:1]")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Undefined control sequence."));

    const doc = useDocumentStore.getState();
    expect(doc.activeFileId).toBe("chapter_tex");
    // Line 4 start offset = "Line 1\nLine 2\nLine 3\n".length = 21
    expect(doc.jumpToPosition).toBe(21);
  });

  it("PdfPreview empty-PDF error screen renders clickable parsed LaTeX rows", () => {
    useDocumentStore.setState({
      compileError:
        "! Undefined control sequence.\n./chapters/intro.tex:4: \\badcmd",
    });

    render(<PdfPreview />);

    expect(screen.getByText("Compilation Failed")).toBeInTheDocument();
    expect(screen.getByText("chapters/intro.tex:4")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Undefined control sequence."));

    const doc = useDocumentStore.getState();
    expect(doc.activeFileId).toBe("chapter_tex");
    expect(doc.jumpToPosition).toBe(21);
  });

  it("PdfPreview stale-PDF overlay renders clickable Typst diagnostic rows", () => {
    documentBufferRegistry.loadBuffer(
      "main_typ",
      "= Title\nLine 2\n#broken()\n",
    );
    useDocumentStore.setState({
      activeFileId: "main_typ",
      files: [
        {
          id: "main_typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/proj/main.typ",
          type: "typst",
        },
      ],
      compileError: "main.typ:3 — unknown variable: broken",
    });
    useDocumentStore
      .getState()
      .setPdfData(new Uint8Array([0x25, 0x50, 0x44, 0x46]), "main_typ");
    useDocumentStore.setState({
      compileError: "main.typ:3 — unknown variable: broken",
    });

    setTypstDiagnostics("main.typ", [
      {
        severity: "error",
        message: "unknown variable: broken",
        file: "main.typ",
        line: 3,
        column: 2,
        hints: [],
      },
    ]);

    render(<PdfPreview />);

    const expandBtn = screen.getByTitle("Expand error details");
    fireEvent.click(expandBtn);

    const row = screen.getByRole("button", {
      name: /unknown variable: broken/i,
    });
    fireEvent.click(row);

    const doc = useDocumentStore.getState();
    expect(doc.activeFileId).toBe("main_typ");
    // "= Title\nLine 2\n" = 8 + 7 = 15, col 2 => +1 = 16
    expect(doc.jumpToPosition).toBe(16);
  });

  it("WorkspaceLayout Activity Bar badge tracks Typst and parsed LaTeX error counts", () => {
    useDocumentStore.setState({
      compileError:
        "! Undefined control sequence.\nl.4 \\bad\n! Missing $ inserted.\nl.5 x",
    });

    const { rerender } = render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    const problemsBtn = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });
    expect(problemsBtn).toHaveTextContent("2");

    // Populate Typst diagnostics (3 items) -> badge uses Typst count
    act(() => {
      setTypstDiagnostics("main.typ", [
        {
          severity: "error",
          message: "err 1",
          file: "main.typ",
          line: 1,
          column: 1,
          hints: [],
        },
        {
          severity: "error",
          message: "err 2",
          file: "main.typ",
          line: 2,
          column: 1,
          hints: [],
        },
        {
          severity: "warning",
          message: "warn 1",
          file: "main.typ",
          line: 3,
          column: 1,
          hints: [],
        },
      ]);
    });
    expect(problemsBtn).toHaveTextContent("3");

    // Clean compile clears both -> badge disappears
    act(() => {
      clearTypstDiagnostics();
      useDocumentStore.setState({ compileError: null });
    });
    rerender(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );
    expect(problemsBtn.textContent).toBe("");
  });

  it("LatexEditor triggers forceLinting when typstDiagnosticsRegistry updates for .typ files", () => {
    documentBufferRegistry.loadBuffer("main_typ", "= Heading\n#foo()");
    useDocumentStore.setState({
      activeFileId: "main_typ",
      files: [
        {
          id: "main_typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/proj/main.typ",
          type: "typst",
        },
      ],
    });

    render(
      <TooltipProvider>
        <LatexEditor />
      </TooltipProvider>,
    );
    forceLintingMock.mockClear();

    act(() => {
      setTypstDiagnostics("main.typ", [
        {
          severity: "error",
          message: "unknown variable: foo",
          file: "main.typ",
          line: 2,
          column: 2,
          hints: [],
        },
      ]);
    });

    expect(forceLintingMock).toHaveBeenCalledTimes(1);

    act(() => {
      clearTypstDiagnostics();
    });

    expect(forceLintingMock).toHaveBeenCalledTimes(2);
  });
});
