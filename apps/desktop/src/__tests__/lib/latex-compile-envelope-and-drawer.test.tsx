import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Text } from "@codemirror/state";
import {
  appendBoundedLog,
  classifyLogLine,
  MAX_RAW_LOG_BYTES,
  utf8ByteLength,
} from "@/lib/latex-log-buffer";
import { mapLatexDiagnosticToCM } from "@/components/workspace/editor/latex-compile-linter";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { RawLogDrawer } from "@/components/workspace/raw-log-drawer";
import {
  useDocumentStore,
  getPdfBytes,
  clearPdfBytesCache,
} from "@/stores/document-store";
import { useWorkspaceNavigationStore } from "@/stores/workspace-navigation-store";
import type {
  LatexCompileEnvelope,
  LatexDiagnostic,
} from "@/lib/latex-compiler";

const SAMPLE_FILES = [
  {
    id: "main.tex",
    name: "main.tex",
    relativePath: "main.tex",
    absolutePath: "/proj/main.tex",
    type: "tex" as const,
    isDirty: false,
    content: [
      "\\documentclass{article}",
      "\\begin{document}",
      "asymptotic bounds \\cite{smith2024} for NISQ devices.",
      "\\textbfx{Results} indicate a 23.4\\% reduction.",
      "\\end{document}",
    ].join("\n"),
  },
  {
    id: "sections/methods.tex",
    name: "methods.tex",
    relativePath: "sections/methods.tex",
    absolutePath: "/proj/sections/methods.tex",
    type: "tex" as const,
    isDirty: false,
    content: "Line 1\nLine 2\nOverfull paragraph line here.\n",
  },
];

const SAMPLE_DIAGNOSTICS: LatexDiagnostic[] = [
  {
    severity: "error",
    file: "main.tex",
    line: 4,
    column: 1,
    message: "Undefined control sequence \\textbfx",
    raw: "! Undefined control sequence.\nl.4 \\textbfx{Results}",
  },
  {
    severity: "warning",
    file: "main.tex",
    line: 3,
    column: 1,
    message: "Citation 'smith2024' on page 2 undefined",
    raw: "LaTeX Warning: Citation 'smith2024' on page 2 undefined on input line 3.",
  },
  {
    severity: "bad_box",
    file: "sections/methods.tex",
    line: 3,
    column: 1,
    message: "Overfull \\hbox (14.2pt too wide) in paragraph at lines 3--4",
    raw: "Overfull \\hbox (14.2pt too wide) in paragraph at lines 3--4",
  },
];

const SAMPLE_RAW_LOG = [
  "Running Tectonic 0.15.0 (TeX Live 2023/dev)...",
  "(./main.tex (/usr/share/texmf/tex/latex/base/article.cls)",
  "LaTeX Warning: Citation 'smith2024' on page 2 undefined on input line 3.",
  "(./sections/methods.tex",
  "Overfull \\hbox (14.2pt too wide) in paragraph at lines 3--4",
  "! Undefined control sequence.",
  "l.4 \\textbfx{Results} indicate a 23.4\\% reduction.",
  "Output written on main.pdf (6 pages).",
].join("\n");

describe("LaTeX compile envelope, log buffer, linter, ProblemsDock & RawLogDrawer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    useWorkspaceNavigationStore.setState({ rawLogDrawerOpen: false });
    useDocumentStore.setState({
      projectRoot: "/proj",
      initialized: true,
      activeFileId: "main.tex",
      files: SAMPLE_FILES,
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
      jumpToPosition: null,
      latexDiagnosticsByRoot: new Map(),
      latexRawLogByRoot: new Map(),
      latexBuildReportByRoot: new Map(),
      latexActiveCompileIdByRoot: new Map(),
      latexDiagnosticsRevision: 0,
    });
  });

  it("ring-buffer truncates streamed logs at 1 MiB on newline boundaries", () => {
    const line = `${"a".repeat(100)}\n`;
    const big = line.repeat(12_000); // ~1.21 MB > 1 MiB
    const truncated = appendBoundedLog("", big, MAX_RAW_LOG_BYTES);
    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(MAX_RAW_LOG_BYTES);
    expect(truncated.startsWith("a".repeat(100))).toBe(true);
    expect(truncated.endsWith(line)).toBe(true);
  });

  it("classifies raw log lines into error, warning, bad_box, and info", () => {
    expect(classifyLogLine("! Undefined control sequence.")).toBe("error");
    expect(classifyLogLine("l.51 \\textbfx{Results}")).toBe("error");
    expect(
      classifyLogLine("LaTeX Warning: Citation 'smith2024' undefined"),
    ).toBe("warning");
    expect(
      classifyLogLine("Overfull \\hbox (14.2pt too wide) in paragraph"),
    ).toBe("bad_box");
    expect(classifyLogLine("Output written on main.pdf (6 pages).")).toBe(
      "info",
    );
  });

  it("enforces monotonic compile_id so superseded chunks cannot interleave", () => {
    const store = useDocumentStore.getState();
    store.appendLatexLogChunk("main.tex", 5, "compile 5 line 1\n", true);
    store.appendLatexLogChunk("main.tex", 4, "stale compile 4 line\n", false);
    store.appendLatexLogChunk("main.tex", 5, "compile 5 line 2\n", false);

    const log = useDocumentStore.getState().latexRawLogByRoot.get("main.tex");
    expect(log).toBe("compile 5 line 1\ncompile 5 line 2\n");

    // Newer compile_id resets the buffer
    useDocumentStore
      .getState()
      .appendLatexLogChunk("main.tex", 6, "compile 6 start\n", false);
    expect(useDocumentStore.getState().latexRawLogByRoot.get("main.tex")).toBe(
      "compile 6 start\n",
    );
  });

  it("atomically applies LatexCompileEnvelope to useDocumentStore", () => {
    const envelope: LatexCompileEnvelope = {
      compileId: 9,
      success: true,
      pdfBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      error: null,
      report: {
        engine: "Tectonic (XeTeX)",
        requestedEngine: null,
        pages: 6,
        fidelity: [],
      },
      diagnostics: SAMPLE_DIAGNOSTICS,
      rawLog: SAMPLE_RAW_LOG,
      superseded: false,
    };

    useDocumentStore
      .getState()
      .applyLatexCompileEnvelope("main.tex", envelope, 3);

    const state = useDocumentStore.getState();
    expect(Array.from(getPdfBytes("main.tex") ?? [])).toEqual([
      0x25, 0x50, 0x44, 0x46,
    ]);
    expect(state.latexDiagnosticsByRoot.get("main.tex")).toHaveLength(3);
    expect(state.latexRawLogByRoot.get("main.tex")).toBe(SAMPLE_RAW_LOG);
    expect(state.latexBuildReportByRoot.get("main.tex")?.pages).toBe(6);
    expect(state.lastCompiledGenerations.get("main.tex")).toBe(3);
    expect(state.latexDiagnosticsRevision).toBe(1);
  });

  it("maps LaTeX diagnostics to CodeMirror diagnostics with clamped lines and severities", () => {
    const doc = Text.of(SAMPLE_FILES[0].content.split("\n"));
    const errCM = mapLatexDiagnosticToCM(
      SAMPLE_DIAGNOSTICS[0],
      doc,
      "main.tex",
      "/proj/main.tex",
      SAMPLE_FILES[0].content,
    );
    const warnCM = mapLatexDiagnosticToCM(
      SAMPLE_DIAGNOSTICS[1],
      doc,
      "main.tex",
    );
    const badBoxCM = mapLatexDiagnosticToCM(
      SAMPLE_DIAGNOSTICS[2],
      doc,
      "sections/methods.tex",
    );

    expect(errCM.severity).toBe("error");
    expect(errCM.source).toBe("latex");
    expect(errCM.from).toBeLessThan(errCM.to);
    expect(warnCM.severity).toBe("warning");
    expect(badBoxCM.severity).toBe("info");
  });

  it("ProblemsDock displays Errors, Warnings, Bad Boxes pills, filters rows, and toggles Raw Log", () => {
    useDocumentStore.setState({
      latexDiagnosticsByRoot: new Map([["main.tex", SAMPLE_DIAGNOSTICS]]),
    });
    const onToggleRawLog = vi.fn();

    render(
      <ProblemsDock
        isOpen={true}
        onToggle={() => {}}
        rawLogOpen={false}
        onToggleRawLog={onToggleRawLog}
      />,
    );

    expect(screen.getByText("Errors (1)")).toBeInTheDocument();
    expect(screen.getByText("Warnings (1)")).toBeInTheDocument();
    expect(screen.getByText("Bad Boxes (1)")).toBeInTheDocument();

    // Filter to Warnings only
    fireEvent.click(screen.getByText("Warnings (1)"));
    expect(
      screen.getByText("Citation 'smith2024' on page 2 undefined"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Undefined control sequence \\textbfx"),
    ).not.toBeInTheDocument();

    // Filter to Bad Boxes and click to jump
    fireEvent.click(screen.getByText("Bad Boxes (1)"));
    const badBoxRow = screen.getByText(
      "Overfull \\hbox (14.2pt too wide) in paragraph at lines 3--4",
    );
    fireEvent.click(badBoxRow);
    expect(useDocumentStore.getState().activeFileId).toBe(
      "sections/methods.tex",
    );

    // Toggle Raw Log button
    fireEvent.click(screen.getByTestId("toggle-raw-log-button"));
    expect(onToggleRawLog).toHaveBeenCalledTimes(1);
  });

  it("RawLogDrawer streams live output, filters by severity and search, copies, and downloads .log", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const createObjectURL = vi.fn(() => "blob:mock-log");
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    useDocumentStore.setState({
      isCompiling: true,
      latexRawLogByRoot: new Map([["main.tex", SAMPLE_RAW_LOG]]),
      latexBuildReportByRoot: new Map([
        [
          "main.tex",
          {
            engine: "Tectonic (XeTeX)",
            requestedEngine: null,
            pages: 6,
            fidelity: [],
          },
        ],
      ]),
    });

    const onClose = vi.fn();
    render(<RawLogDrawer isOpen={true} onClose={onClose} />);

    expect(screen.getByText("Raw Compile Log")).toBeInTheDocument();
    expect(screen.getByTestId("raw-log-streaming-badge")).toBeInTheDocument();
    expect(
      screen.getByText(/Tectonic \(XeTeX\) · 8 lines/),
    ).toBeInTheDocument();

    // Filter to Errors only
    fireEvent.click(screen.getByRole("button", { name: "Errors" }));
    expect(
      screen.getByText("! Undefined control sequence."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Citation 'smith2024'/)).not.toBeInTheDocument();

    // Back to All and search
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.change(screen.getByLabelText("Search log"), {
      target: { value: "smith2024" },
    });
    expect(screen.getByText(/Citation 'smith2024'/)).toBeInTheDocument();
    expect(
      screen.queryByText("! Undefined control sequence."),
    ).not.toBeInTheDocument();

    // Copy and Download
    fireEvent.click(screen.getByLabelText("Copy log"));
    expect(writeText).toHaveBeenCalledWith(SAMPLE_RAW_LOG);

    fireEvent.click(screen.getByLabelText("Download .log"));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-log");

    // Close button
    fireEvent.click(screen.getByLabelText("Close Raw Compile Log"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
