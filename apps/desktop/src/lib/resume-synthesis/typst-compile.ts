import { invoke } from "@tauri-apps/api/core";
import { isTypstCompileErrorResponse } from "@/lib/typst-diagnostics";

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

/** Mirrors Rust `TypstCompileResult`. */
export interface TypstCompileResult {
  success: boolean;
  page_count: number;
  errors: TypstDiagnostic[];
  warnings: TypstDiagnostic[];
  duration_ms: number;
  pdf_bytes?: Uint8Array | number[] | null;
}

interface TypstCompileFrameMetadata {
  page_count: number;
  duration_ms: number;
  warnings: TypstDiagnostic[];
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Decode a framed binary response from `career_typst_compile`.
 *
 * Wire layout: `[4-byte LE u32 metadata length][UTF-8 JSON metadata][raw PDF bytes]`.
 * Returns a zero-copy `Uint8Array` view over the PDF slice of `buffer`.
 */
export function decodeTypstCompileFrame(
  buffer: ArrayBuffer,
): TypstCompileResult {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new Error(
      "Malformed Typst IPC frame: expected an ArrayBuffer payload",
    );
  }
  if (buffer.byteLength < 4) {
    throw new Error(
      `Malformed Typst IPC frame: expected at least 4 header bytes, got ${buffer.byteLength}`,
    );
  }

  const view = new DataView(buffer);
  const metaLen = view.getUint32(0, true);
  if (metaLen > buffer.byteLength - 4) {
    throw new Error(
      `Malformed Typst IPC frame: metadata length ${metaLen} exceeds payload size ${buffer.byteLength - 4}`,
    );
  }

  let parsed: unknown;
  try {
    const metaBytes = new Uint8Array(buffer, 4, metaLen);
    parsed = JSON.parse(utf8Decoder.decode(metaBytes));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Malformed Typst IPC frame: invalid metadata header (${detail})`,
    );
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(
      "Malformed Typst IPC frame: metadata header must be a JSON object",
    );
  }
  const meta = parsed as Partial<TypstCompileFrameMetadata>;
  if (
    typeof meta.page_count !== "number" ||
    typeof meta.duration_ms !== "number" ||
    !Array.isArray(meta.warnings)
  ) {
    throw new Error(
      "Malformed Typst IPC frame: metadata header missing required fields",
    );
  }

  const pdfBytes = new Uint8Array(buffer, 4 + metaLen);
  return {
    success: true,
    page_count: meta.page_count,
    errors: [],
    warnings: meta.warnings,
    duration_ms: meta.duration_ms,
    pdf_bytes: pdfBytes,
  };
}

/** Compile Typst source in-process via the Tauri host. */
export async function typstCompile(
  source: string,
): Promise<TypstCompileResult> {
  try {
    const buffer = await invoke<ArrayBuffer>("career_typst_compile", {
      source,
    });
    return decodeTypstCompileFrame(buffer);
  } catch (error) {
    if (isTypstCompileErrorResponse(error)) {
      return {
        success: false,
        page_count: 0,
        errors: error.errors,
        warnings: error.warnings,
        duration_ms: error.duration_ms,
        pdf_bytes: null,
      };
    }
    throw error;
  }
}

/** Font families the Typst engine can resolve on this machine. */
export async function typstFontFamilies(): Promise<string[]> {
  return invoke<string[]>("career_typst_fonts");
}

export function typstPdfBytes(result: TypstCompileResult): Uint8Array | null {
  if (!result.pdf_bytes || result.pdf_bytes.length === 0) return null;
  if (result.pdf_bytes instanceof Uint8Array) return result.pdf_bytes;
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
