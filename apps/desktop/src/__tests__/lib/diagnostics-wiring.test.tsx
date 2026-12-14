import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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
import {
  clearLatexDiagnostics,
  getAllLatexDiagnostics,
  setLatexBuildDiagnostics,
} from "@/lib/latex-diagnostics";
import { invoke } from "@tauri-apps/api/core";
import { useDocumentStore, clearPdfBytesCache } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useSettingsStore } from "@/stores/settings-store";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { LatexEditor } from "@/components/workspace/editor/latex-editor";
import { TooltipProvider } from "@/components/ui/tooltip";

const SAMPLE_TEX_FILES = [
  {
    id: "main_tex",
    name: "main.tex",
    relativePath: "main.tex",
    absolutePath: "/proj/main.tex",
    type: "tex" as const,
    isDirty: false,
    content: [
      "\\documentclass{article}",
      "\\begin{document}",
      "Hello",
      "\\badcommand",
      "\\end{document}",
    ].join("\n"),
  },
  {
    id: "chapter_tex",
    name: "intro.tex",
    relativePath: "chapters/intro.tex",
    absolutePath: "/proj/chapters/intro.tex",
    type: "tex" as const,
    isDirty: false,
    content: ["Line 1", "Line 2", "Line 3", "Line 4 error here"].join("\n"),
  },
];

describe("Diagnostics wiring (Typst registry & LaTeX parser)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTypstDiagnostics();
    clearLatexDiagnostics();
    clearPdfBytesCache();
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
    clearLatexDiagnostics();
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
    useDocumentStore.setState({
      activeFileId: "main_typ",
      files: [
        {
          id: "main_typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/proj/main.typ",
          type: "typst",
          isDirty: false,
          content: "= Title\nLine 2\n#broken()\n",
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
    useDocumentStore.setState({
      activeFileId: "main_typ",
      files: [
        {
          id: "main_typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/proj/main.typ",
          type: "typst",
          isDirty: false,
          content: "= Heading\n#foo()",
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

  it("closeProject clears latexDiagnosticsRegistry", () => {
    setLatexBuildDiagnostics(
      "main.tex",
      [
        {
          severity: "warning",
          message: "Citation 'smith2024' undefined",
          file: "main.tex",
          line: 3,
        },
      ],
      true,
    );
    expect(getAllLatexDiagnostics()).toHaveLength(1);

    useDocumentStore.getState().closeProject();

    expect(getAllLatexDiagnostics()).toHaveLength(0);
  });

  it("ProblemsDock filters LaTeX Errors, Warnings, and Bad Boxes and jumps on click", () => {
    setLatexBuildDiagnostics(
      "main.tex",
      [
        {
          severity: "error",
          file: "main.tex",
          line: 4,
          message: "Undefined control sequence.",
        },
        {
          severity: "warning",
          file: "main.tex",
          line: 3,
          message: "Citation 'smith2024' on page 2 undefined",
        },
        {
          severity: "bad_box",
          file: "chapters/intro.tex",
          line: 4,
          message: "Overfull \\hbox (14.2pt too wide) in paragraph",
        },
      ],
      true,
    );

    render(<ProblemsDock isOpen={true} onToggle={() => {}} />);

    expect(screen.getByText("Errors (1)")).toBeInTheDocument();
    expect(screen.getByText("Warnings (1)")).toBeInTheDocument();
    expect(screen.getByText("Bad Boxes (1)")).toBeInTheDocument();

    // Filter to Bad Boxes only
    fireEvent.click(screen.getByText("Bad Boxes (1)"));
    expect(
      screen.getByText("Overfull \\hbox (14.2pt too wide) in paragraph"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Undefined control sequence."),
    ).not.toBeInTheDocument();

    // Clicking bad box row jumps to chapters/intro.tex line 4
    fireEvent.click(
      screen.getByText("Overfull \\hbox (14.2pt too wide) in paragraph"),
    );
    const doc = useDocumentStore.getState();
    expect(doc.activeFileId).toBe("chapter_tex");
    expect(doc.jumpToPosition).toBe(21);
  });

  it("ProblemsDock Raw Log tab fetches latex_raw_log on demand and supports search", async () => {
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "count_project_context") return 0;
      if (cmd === "detect_editors") return [];
      if (cmd === "latex_raw_log") {
        return [
          "This is XeTeX, Version 3.141592653",
          "(./main.tex",
          "LaTeX Warning: Citation `smith2024' undefined on input line 37.",
          "Overfull \\hbox (14.2pt too wide) in paragraph at lines 44--45",
        ].join("\n");
      }
      return null;
    });

    render(<ProblemsDock isOpen={true} onToggle={() => {}} />);

    // Raw log must NOT be fetched while Problems tab is active
    expect(invokeMock).not.toHaveBeenCalledWith("latex_raw_log", {
      projectDir: "/proj",
    });

    // Switch to Raw Log tab
    fireEvent.click(screen.getByRole("tab", { name: "Raw Log" }));

    expect(
      await screen.findByText(/Citation `smith2024' undefined/),
    ).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("latex_raw_log", {
      projectDir: "/proj",
    });

    // Search filters raw log lines
    const searchInput = screen.getByPlaceholderText("Search raw log...");
    fireEvent.change(searchInput, { target: { value: "Overfull" } });
    expect(screen.getByText("1 match")).toBeInTheDocument();
    expect(screen.getByText(/Overfull \\hbox/)).toBeInTheDocument();
    expect(screen.queryByText(/This is XeTeX/)).not.toBeInTheDocument();
  });

  it("WorkspaceLayout Activity Bar badge tracks latexDiagnosticsRegistry counts", () => {
    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    const problemsBtn = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });
    expect(problemsBtn.textContent).toBe("");

    act(() => {
      setLatexBuildDiagnostics(
        "main.tex",
        [
          {
            severity: "warning",
            file: "main.tex",
            line: 3,
            message: "Citation undefined",
          },
          {
            severity: "bad_box",
            file: "main.tex",
            line: 4,
            message: "Overfull \\hbox",
          },
        ],
        true,
      );
    });
    expect(problemsBtn).toHaveTextContent("2");
  });

  it("LatexEditor triggers forceLinting when latexDiagnosticsRegistry updates for .tex files", () => {
    render(
      <TooltipProvider>
        <LatexEditor />
      </TooltipProvider>,
    );
    forceLintingMock.mockClear();

    act(() => {
      setLatexBuildDiagnostics(
        "main.tex",
        [
          {
            severity: "warning",
            file: "main.tex",
            line: 3,
            message: "Citation undefined",
          },
        ],
        true,
      );
    });

    expect(forceLintingMock).toHaveBeenCalledTimes(1);

    act(() => {
      clearLatexDiagnostics();
    });

    expect(forceLintingMock).toHaveBeenCalledTimes(2);
  });
});
