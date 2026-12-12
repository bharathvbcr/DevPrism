import { invoke } from "@tauri-apps/api/core";

/** Mirrors Rust `TypstDiagnostic`. Line/column are 1-based. */
export interface TypstDiagnostic {
  severity: "error" | "warning";
  message: string;
  /** Project-relative path of the offending file; null for detached spans. */
  file: string | null;
  line: number | null;
  column: number | null;
  hints: string[];
}

/** Mirrors Rust `TypstBuildReport`. */
export interface TypstBuildReport {
  page_count: number;
  duration_ms: number;
  warnings: TypstDiagnostic[];
}

/** Mirrors Rust `TypstCompileErrorResponse`. */
export interface TypstCompileErrorResponse {
  message: string;
  errors: TypstDiagnostic[];
  warnings: TypstDiagnostic[];
  duration_ms: number;
}

/** Mirrors Rust `TypstCompileResult`. */
export interface TypstCompileResult {
  success: boolean;
  page_count: number;
  errors: TypstDiagnostic[];
  warnings: TypstDiagnostic[];
  duration_ms: number;
  pdf_bytes?: Uint8Array | number[] | null;
}

let nextCompileSeq = 0;

function createCompileId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  nextCompileSeq += 1;
  return `typst-${Date.now()}-${nextCompileSeq}`;
}

export function isTypstCompileErrorResponse(
  value: unknown,
): value is TypstCompileErrorResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "errors" in value &&
    Array.isArray((value as { errors?: unknown }).errors)
  );
}

/**
 * Compile Typst source in-process via the Tauri host.
 *
 * Receives raw PDF bytes as an `ArrayBuffer` (zero JSON number-array overhead)
 * and fetches keyed compile metadata via `career_typst_build_report`.
 */
export async function typstCompile(
  source: string,
): Promise<TypstCompileResult> {
  const compileId = createCompileId();
  const started = performance.now();
  try {
    const buffer = await invoke<ArrayBuffer>("career_typst_compile", {
      source,
      compileId,
    });
    const pdfBytes = new Uint8Array(buffer);
    let report: TypstBuildReport | null = null;
    try {
      report = await invoke<TypstBuildReport | null>(
        "career_typst_build_report",
        { compileId },
      );
    } catch {
      // Missing or failed report lookup must never break a successful PDF render.
      report = null;
    }
    return {
      success: true,
      page_count: report?.page_count ?? 0,
      errors: [],
      warnings: report?.warnings ?? [],
      duration_ms:
        report?.duration_ms ?? Math.round(performance.now() - started),
      pdf_bytes: pdfBytes,
    };
  } catch (err) {
    if (isTypstCompileErrorResponse(err)) {
      return {
        success: false,
        page_count: 0,
        errors: err.errors,
        warnings: err.warnings ?? [],
        duration_ms: err.duration_ms ?? 0,
        pdf_bytes: null,
      };
    }
    const message =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : String(err);
    return {
      success: false,
      page_count: 0,
      errors: [
        {
          severity: "error",
          message,
          file: null,
          line: null,
          column: null,
          hints: [],
        },
      ],
      warnings: [],
      duration_ms: Math.round(performance.now() - started),
      pdf_bytes: null,
    };
  }
}

/** Font families the Typst engine can resolve on this machine. */
export async function typstFontFamilies(): Promise<string[]> {
  return invoke<string[]>("career_typst_fonts");
}

export function typstPdfBytes(result: TypstCompileResult): Uint8Array | null {
  if (!result.pdf_bytes || result.pdf_bytes.length === 0) return null;
  if (result.pdf_bytes instanceof Uint8Array) {
    return result.pdf_bytes;
  }
  return Uint8Array.from(result.pdf_bytes);
}

/**
 * Human-readable one-line summary of a compile outcome, for the pipeline UI.
 */
export function summarizeTypstResult(result: TypstCompileResult): string {
  if (result.success) {
    const pages =
      result.page_count === 1 ? "1 page" : `${result.page_count} pages`;
    const warn =
      result.warnings.length > 0
        ? `, ${result.warnings.length} warning(s)`
        : "";
    return `Compiled ${pages} in ${result.duration_ms}ms${warn}`;
  }
  const first = result.errors[0];
  if (!first) return "Compile failed";
  const at = first.line != null ? ` (line ${first.line})` : "";
  return `${first.message}${at}`;
}
