/**
 * `project-compile.ts` is the single point where a resolved compile target is
 * turned into PDF bytes for the whole workspace — the toolbar, the preview, the
 * auto-recompile scheduler and the agent all funnel through it. It had no
 * tests; these pin the engine routing and the failure surfaces.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}));

const applyLatexCompileEnvelope = vi.fn();
// `compileLatex` reaches into stores for personalization telemetry; keep the
// unit under test focused on routing rather than dragging the whole app in.
vi.mock("@/stores/document-store", () => ({
  useDocumentStore: {
    getState: () => ({
      files: [],
      applyLatexCompileEnvelope,
    }),
  },
  getPdfBytes: () => null,
}));
vi.mock("@/stores/personalization-store", () => ({
  usePersonalizationStore: {
    getState: () => ({ incrementDocumentClass: () => {} }),
  },
}));
vi.mock("@/lib/personalization", () => ({
  recordPersonalizationEvent: () => {},
}));

import { compileTargetToPdf, formatTypstErrors } from "@/lib/project-compile";
import type { TypstCompileResult } from "@/lib/resume-synthesis/typst-compile";
import {
  clearTypstDiagnostics,
  getAllTypstDiagnostics,
  getTypstDiagnostics,
  setTypstDiagnostics,
} from "@/lib/typst-diagnostics";

function typstResult(
  over: Partial<TypstCompileResult> = {},
): TypstCompileResult {
  return {
    success: true,
    page_count: 1,
    errors: [],
    warnings: [],
    duration_ms: 1,
    pdf_bytes: [0x25, 0x50, 0x44, 0x46],
    ...over,
  };
}

beforeEach(() => {
  invoke.mockReset();
  applyLatexCompileEnvelope.mockReset();
  clearTypstDiagnostics();
});

describe("formatTypstErrors", () => {
  it("renders file:line — message, one per line", () => {
    const out = formatTypstErrors(
      typstResult({
        success: false,
        pdf_bytes: null,
        errors: [
          {
            severity: "error",
            message: "unclosed delimiter",
            file: "main.typ",
            line: 12,
            column: 3,
            hints: [],
          },
          {
            severity: "error",
            message: "unknown variable",
            file: "lib.typ",
            line: 4,
            column: 1,
            hints: ["did you mean `x`?"],
          },
        ],
      }),
    );
    expect(out).toBe(
      "main.typ:12 — unclosed delimiter\n" +
        "lib.typ:4 — unknown variable (did you mean `x`?)",
    );
  });

  it("degrades gracefully when a diagnostic has no location", () => {
    const out = formatTypstErrors(
      typstResult({
        success: false,
        pdf_bytes: null,
        errors: [
          {
            severity: "error",
            message: "page limit exceeded",
            file: null,
            line: null,
            column: null,
            hints: [],
          },
        ],
      }),
    );
    expect(out).toBe("page limit exceeded");
  });

  it("uses a bare line number when the file is unknown", () => {
    const out = formatTypstErrors(
      typstResult({
        success: false,
        pdf_bytes: null,
        errors: [
          {
            severity: "error",
            message: "boom",
            file: null,
            line: 7,
            column: null,
            hints: [],
          },
        ],
      }),
    );
    expect(out).toBe("line 7 — boom");
  });

  it("falls back to the summary when there are no error diagnostics", () => {
    // A failed compile with no diagnostics must still say something useful.
    const out = formatTypstErrors(
      typstResult({ success: false, pdf_bytes: null, errors: [] }),
    );
    expect(out.length).toBeGreaterThan(0);
  });
});

function pdfBuffer(bytes: number[] = [0x25, 0x50, 0x44, 0x46]): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function latexEnvelope(
  bytes: number[] = [1, 2, 3],
  overrides: Record<string, unknown> = {},
) {
  const b64 = btoa(String.fromCharCode(...bytes));
  return {
    compile_id: 1,
    success: true,
    pdf_base64: b64,
    error: null,
    report: {
      engine: "Tectonic (XeTeX)",
      requested_engine: null,
      pages: 1,
      fidelity: [],
    },
    diagnostics: [],
    raw_log: "Output written on main.pdf (1 page).",
    superseded: false,
    ...overrides,
  };
}

describe("compileTargetToPdf routing", () => {
  it("sends a typst target to typst_compile_document and wraps ArrayBuffer directly", async () => {
    const buf = pdfBuffer();
    invoke.mockResolvedValueOnce(buf);
    const bytes = await compileTargetToPdf("/proj", "main.typ", "typst", false);

    expect(invoke).toHaveBeenCalledWith("typst_compile_document", {
      projectDir: "/proj",
      mainFile: "main.typ",
    });
    expect(bytes.buffer).toBe(buf);
    expect(Array.from(bytes)).toEqual([0x25, 0x50, 0x44, 0x46]);
  });

  it("sends a latex target to compile_latex with the backend flag and unpacks envelope", async () => {
    invoke.mockResolvedValueOnce(
      latexEnvelope([1, 2, 3], {
        diagnostics: [
          {
            severity: "warning",
            file: "main.tex",
            line: 12,
            column: 1,
            message: "Citation undefined",
            raw: null,
          },
        ],
      }),
    );
    const bytes = await compileTargetToPdf("/proj", "main.tex", "latex", true, {
      rootId: "main_tex",
      compiledGeneration: 4,
    });

    expect(invoke).toHaveBeenCalledWith("compile_latex", {
      projectDir: "/proj",
      mainFile: "main.tex",
      useTexlive: true,
    });
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(applyLatexCompileEnvelope).toHaveBeenCalledWith(
      "main_tex",
      expect.objectContaining({
        compileId: 1,
        success: true,
        rawLog: "Output written on main.pdf (1 page).",
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ severity: "warning", line: 12 }),
        ]),
      }),
      4,
    );
  });

  it("stores diagnostics and raw log even when latex envelope reports failure", async () => {
    invoke.mockResolvedValueOnce(
      latexEnvelope([], {
        compile_id: 2,
        success: false,
        pdf_base64: null,
        error:
          "Compilation failed (Tectonic (XeTeX))\n\n! Undefined control sequence.",
        diagnostics: [
          {
            severity: "error",
            file: "main.tex",
            line: 51,
            column: 1,
            message: "Undefined control sequence \\textbfx",
            raw: null,
          },
        ],
        raw_log: "! Undefined control sequence.\nl.51 \\textbfx{Results}",
      }),
    );

    await expect(
      compileTargetToPdf("/proj", "main.tex", "latex", false, {
        rootId: "main_tex",
      }),
    ).rejects.toThrow("Undefined control sequence");

    expect(applyLatexCompileEnvelope).toHaveBeenCalledWith(
      "main_tex",
      expect.objectContaining({
        compileId: 2,
        success: false,
        rawLog: "! Undefined control sequence.\nl.51 \\textbfx{Results}",
      }),
      undefined,
    );
  });

  it("throws formatted diagnostics when a typst compile fails", async () => {
    invoke.mockRejectedValueOnce({
      message: "main.typ:9: unclosed delimiter",
      duration_ms: 4,
      warnings: [],
      errors: [
        {
          severity: "error",
          message: "unclosed delimiter",
          file: "main.typ",
          line: 9,
          column: 1,
          hints: [],
        },
      ],
    });
    await expect(
      compileTargetToPdf("/proj", "main.typ", "typst", false),
    ).rejects.toThrow("main.typ:9 — unclosed delimiter");
  });

  it("treats an empty PDF ArrayBuffer as a failure", async () => {
    invoke.mockResolvedValueOnce(new ArrayBuffer(0));
    await expect(
      compileTargetToPdf("/proj", "main.typ", "typst", false),
    ).rejects.toThrow("empty PDF");
  });

  it("propagates a host-side error (timeout, missing engine)", async () => {
    invoke.mockRejectedValueOnce(
      "Compilation did not finish within 180s and was stopped.",
    );
    await expect(
      compileTargetToPdf("/proj", "main.tex", "latex", false),
    ).rejects.toBeTruthy();
  });

  it("never routes a latex target to the typst commands", async () => {
    invoke.mockResolvedValueOnce(latexEnvelope([1]));
    await compileTargetToPdf("/proj", "main.tex", "latex", false);
    const commands = invoke.mock.calls.map((c) => c[0]);
    expect(commands).not.toContain("typst_compile_document");
    expect(commands).not.toContain("career_typst_compile_project");
    expect(commands).not.toContain("career_typst_compile");
  });

  it("never routes a typst target to the latex command", async () => {
    invoke.mockResolvedValueOnce(pdfBuffer());
    await compileTargetToPdf("/proj", "main.typ", "typst", true);
    const commands = invoke.mock.calls.map((c) => c[0]);
    expect(commands).not.toContain("compile_latex");
  });

  it("populates typstDiagnosticsRegistry grouped by file on failing typst compile", async () => {
    invoke.mockRejectedValueOnce({
      message: "main.typ:9: unclosed delimiter",
      duration_ms: 4,
      errors: [
        {
          severity: "error",
          message: "unclosed delimiter",
          file: "main.typ",
          line: 9,
          column: 1,
          hints: [],
        },
        {
          severity: "error",
          message: "detached error",
          file: null,
          line: null,
          column: null,
          hints: [],
        },
      ],
      warnings: [
        {
          severity: "warning",
          message: "unused import",
          file: "lib/helpers.typ",
          line: 2,
          column: 1,
          hints: [],
        },
      ],
    });

    await expect(
      compileTargetToPdf("/proj", "main.typ", "typst", false),
    ).rejects.toThrow("main.typ:9 — unclosed delimiter");

    expect(getTypstDiagnostics("main.typ")).toHaveLength(2);
    expect(getTypstDiagnostics("lib/helpers.typ")).toHaveLength(1);
    expect(getAllTypstDiagnostics()).toHaveLength(3);
  });

  it("clears typstDiagnosticsRegistry on clean typst build and on latex build", async () => {
    setTypstDiagnostics("main.typ", [
      {
        severity: "error",
        message: "stale error",
        file: "main.typ",
        line: 1,
        column: 1,
        hints: [],
      },
    ]);
    expect(getAllTypstDiagnostics()).toHaveLength(1);

    // Clean Typst build clears stale diagnostics
    invoke.mockResolvedValueOnce(pdfBuffer());
    await compileTargetToPdf("/proj", "main.typ", "typst", false);
    expect(getAllTypstDiagnostics()).toHaveLength(0);

    // Populate again, then run a LaTeX build — should also clear Typst diagnostics
    setTypstDiagnostics("main.typ", [
      {
        severity: "warning",
        message: "stale warning",
        file: "main.typ",
        line: 2,
        column: 1,
        hints: [],
      },
    ]);
    invoke.mockResolvedValueOnce(latexEnvelope([1, 2, 3]));
    await compileTargetToPdf("/proj", "main.tex", "latex", false);
    expect(getAllTypstDiagnostics()).toHaveLength(0);
  });
});
