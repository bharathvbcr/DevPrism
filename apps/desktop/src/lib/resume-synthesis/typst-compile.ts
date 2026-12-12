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

/** Mirrors Rust `TypstCompileResult`. */
export interface TypstCompileResult {
  success: boolean;
  page_count: number;
  errors: TypstDiagnostic[];
  warnings: TypstDiagnostic[];
  duration_ms: number;
  /** Base64-encoded PDF bytes from Tauri IPC (or raw bytes in test fixtures). */
  pdf_bytes?: string | Uint8Array | number[] | null;
}

/** Compile Typst source in-process via the Tauri host. */
export async function typstCompile(
  source: string,
): Promise<TypstCompileResult> {
  return invoke<TypstCompileResult>("career_typst_compile", { source });
}

/** Font families the Typst engine can resolve on this machine. */
export async function typstFontFamilies(): Promise<string[]> {
  return invoke<string[]>("career_typst_fonts");
}

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const uint8WithFromBase64 = Uint8Array as Uint8ArrayConstructor & {
    fromBase64?: (input: string) => Uint8Array;
  };
  if (typeof uint8WithFromBase64.fromBase64 === "function") {
    return uint8WithFromBase64.fromBase64(base64);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function typstPdfBytes(result: TypstCompileResult): Uint8Array | null {
  const raw = result.pdf_bytes;
  if (!raw) return null;
  if (typeof raw === "string") {
    if (raw.length === 0) return null;
    const decoded = decodeBase64ToUint8Array(raw);
    return decoded.length > 0 ? decoded : null;
  }
  if (raw instanceof Uint8Array) {
    return raw.length > 0 ? raw : null;
  }
  if (raw.length === 0) return null;
  return Uint8Array.from(raw);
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
