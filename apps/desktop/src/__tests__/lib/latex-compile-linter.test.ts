import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Text } from "@codemirror/state";
import { mapLatexDiagnosticToCM } from "@/components/workspace/editor/latex-compile-linter";
import {
  clearLatexDiagnostics,
  getAllLatexDiagnostics,
  getLatexDiagnostics,
  setLatexBuildDiagnostics,
} from "@/lib/latex-diagnostics";

describe("mapLatexDiagnosticToCM", () => {
  const sampleDoc = Text.of([
    "\\documentclass{article}",
    "\\begin{document}",
    "  Building upon \\cite{smith2024},",
    "  \\textbfx{Results}",
    "\\end{document}",
  ]);

  it("maps error, warning, and bad_box severities with trimmed line spans", () => {
    const err = mapLatexDiagnosticToCM(
      {
        severity: "error",
        file: "main.tex",
        line: 4,
        message: "Undefined control sequence.",
      },
      sampleDoc,
      "main.tex",
    );
    expect(err.severity).toBe("error");
    expect(err.source).toBe("latex");
    expect(sampleDoc.sliceString(err.from, err.to)).toBe("\\textbfx{Results}");
    expect(err.actions?.length).toBeGreaterThan(0);

    const warn = mapLatexDiagnosticToCM(
      {
        severity: "warning",
        file: "main.tex",
        line: 3,
        message: "Citation `smith2024' undefined",
      },
      sampleDoc,
      "main.tex",
    );
    expect(warn.severity).toBe("warning");
    expect(sampleDoc.sliceString(warn.from, warn.to)).toBe(
      "Building upon \\cite{smith2024},",
    );

    const badBox = mapLatexDiagnosticToCM(
      {
        severity: "bad_box",
        file: "main.tex",
        line: 3,
        message: "Overfull \\hbox (14.2pt too wide)",
      },
      sampleDoc,
      "main.tex",
    );
    expect(badBox.severity).toBe("info");
  });

  it("clamps out-of-range and missing line numbers safely", () => {
    const tooHigh = mapLatexDiagnosticToCM(
      {
        severity: "error",
        file: "main.tex",
        line: 999,
        message: "EOF error",
      },
      sampleDoc,
      "main.tex",
    );
    const lastLine = sampleDoc.line(sampleDoc.lines);
    expect(tooHigh.from).toBe(lastLine.from);
    expect(tooHigh.to).toBe(lastLine.to);

    const nullLine = mapLatexDiagnosticToCM(
      {
        severity: "warning",
        file: "main.tex",
        line: null,
        message: "Global warning",
      },
      sampleDoc,
      "main.tex",
    );
    const firstLine = sampleDoc.line(1);
    expect(nullLine.from).toBe(firstLine.from);
  });
});

describe("latexDiagnosticsRegistry", () => {
  beforeEach(() => clearLatexDiagnostics());
  afterEach(() => clearLatexDiagnostics());

  it("groups build diagnostics by normalized file path and replaces stale entries", () => {
    setLatexBuildDiagnostics(
      "main.tex",
      [
        {
          severity: "warning",
          file: "./main.tex",
          line: 10,
          message: "Citation undefined",
        },
        {
          severity: "bad_box",
          file: "sections/methods.tex",
          line: 44,
          message: "Overfull \\hbox",
        },
        {
          severity: "error",
          file: null,
          line: 51,
          message: "Undefined control sequence.",
        },
      ],
      true,
    );

    expect(getAllLatexDiagnostics()).toHaveLength(3);
    expect(getLatexDiagnostics("main.tex")).toHaveLength(2);
    expect(getLatexDiagnostics("sections/methods.tex")).toHaveLength(1);

    // Next build with zero diagnostics clears previous ones
    setLatexBuildDiagnostics("main.tex", [], true);
    expect(getAllLatexDiagnostics()).toHaveLength(0);
    expect(getLatexDiagnostics("main.tex")).toHaveLength(0);
  });
});
