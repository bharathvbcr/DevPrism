import { parseCompileErrors } from "@/lib/latex-compiler";
import type { TypstDiagnostic } from "@/lib/typst-diagnostics";
import {
  type CompileDiagnosticInput,
  normalizeDiagnosticPath,
} from "@/stores/diagnostics-store";

/**
 * Convert structured Typst compiler diagnostics into normalized store inputs.
 */
export function fromTypstDiagnostics(
  defaultFile: string,
  diags: TypstDiagnostic[],
): CompileDiagnosticInput[] {
  const fallback = normalizeDiagnosticPath(defaultFile);
  return diags.map((d) => ({
    file: d.file ?? fallback,
    line: d.line ?? null,
    column: d.column ?? null,
    severity: d.severity === "warning" ? "warning" : "error",
    message: d.message,
    source: "typst",
    hints: Array.isArray(d.hints) ? d.hints : [],
  }));
}

/**
 * Parse a LaTeX compile failure string into normalized store inputs using
 * `parseCompileErrors`.
 */
export function fromLatexCompileError(
  defaultFile: string,
  errorText: string,
): CompileDiagnosticInput[] {
  const fallback = normalizeDiagnosticPath(defaultFile);
  const parsed = parseCompileErrors(errorText, fallback);
  if (parsed.length === 0) {
    const trimmed = errorText.trim();
    if (!trimmed) return [];
    return [
      {
        file: fallback,
        line: 1,
        column: 1,
        severity: "error",
        message: trimmed,
        source: "latex",
        hints: [],
      },
    ];
  }

  return parsed.map((err) => ({
    file: err.file ?? fallback,
    line: err.line ?? null,
    column: null,
    severity: "error",
    message: err.message,
    source: "latex",
    hints: [],
  }));
}
