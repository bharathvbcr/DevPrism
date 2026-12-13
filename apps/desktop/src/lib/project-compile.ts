import type { CompileEngineKind } from "@/lib/compile-targets";
import { compileLatex } from "@/lib/latex-compiler";
import type { CompileOptions } from "@/stores/settings-store";
import { useDocumentStore } from "@/stores/document-store";
import {
  isTypstCompileErrorResponse,
  summarizeTypstResult,
  type TypstCompileErrorResponse,
  type TypstCompileResult,
} from "@/lib/resume-synthesis/typst-compile";
import {
  clearTypstDiagnostics,
  setTypstDiagnostics,
  type TypstDiagnostic,
} from "@/lib/typst-diagnostics";
import { compileTypstProject } from "@/lib/typst-project";

type TypstErrorLike =
  | TypstCompileResult
  | TypstCompileErrorResponse
  | {
      errors: TypstDiagnostic[];
      warnings?: TypstDiagnostic[];
      message?: string;
    };

/**
 * Format Typst diagnostics the way the error banner and the AI "fix this"
 * prompt expect: `file:line — message`, most important first.
 */
export function formatTypstErrors(result: TypstErrorLike): string {
  if (result.errors.length === 0) {
    if ("success" in result) return summarizeTypstResult(result);
    if (result.message) return result.message;
    return "Compile failed";
  }
  return result.errors
    .map((e) => {
      const where = e.file
        ? e.line != null
          ? `${e.file}:${e.line}`
          : e.file
        : e.line != null
          ? `line ${e.line}`
          : null;
      const hint = e.hints.length > 0 ? ` (${e.hints[0]})` : "";
      return where ? `${where} — ${e.message}${hint}` : `${e.message}${hint}`;
    })
    .join("\n");
}

function recordTypstDiagnostics(
  targetPath: string,
  diagnostics: TypstDiagnostic[],
): void {
  const byFile = new Map<string, TypstDiagnostic[]>();
  for (const diag of diagnostics) {
    const fileKey = (diag.file || targetPath)
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    const list = byFile.get(fileKey);
    if (list) {
      list.push(diag);
    } else {
      byFile.set(fileKey, [diag]);
    }
  }
  for (const [file, diags] of byFile) {
    setTypstDiagnostics(file, diags);
  }
}

export interface CompileTargetOptions {
  /** Root file id to key diagnostics, raw logs, and PDF bytes under. Defaults to `targetPath`. */
  rootId?: string;
  /** Captured pre-save content generation for atomic store stamping. */
  compiledGeneration?: number | null;
}

/**
 * Compile a resolved target with whichever engine it declares, returning PDF
 * bytes or throwing with an engine-appropriate message.
 *
 * Single entry point so no call site has to re-decide LaTeX vs Typst — pass
 * the `engine` from `resolveCompileTarget` and it does the right thing.
 */
export async function compileTargetToPdf(
  projectRoot: string,
  targetPath: string,
  engine: CompileEngineKind,
  backend: boolean | CompileOptions,
  options?: CompileTargetOptions,
): Promise<Uint8Array> {
  if (engine === "typst") {
    clearTypstDiagnostics();
    try {
      const bytes = await compileTypstProject(projectRoot, targetPath);
      if (bytes.byteLength === 0) {
        throw new Error("Typst compilation produced an empty PDF");
      }
      return bytes;
    } catch (err) {
      if (isTypstCompileErrorResponse(err)) {
        recordTypstDiagnostics(targetPath, [
          ...(err.errors ?? []),
          ...(err.warnings ?? []),
        ]);
        throw new Error(formatTypstErrors(err));
      }
      throw err;
    }
  }
  clearTypstDiagnostics();
  const rootId = options?.rootId ?? targetPath;
  const envelope = await compileLatex(projectRoot, targetPath, backend);
  if (envelope.superseded) {
    throw new Error(
      envelope.error ??
        "Compilation superseded by a newer edit — this build was skipped.",
    );
  }
  const store = useDocumentStore.getState();
  if (typeof store.applyLatexCompileEnvelope === "function") {
    store.applyLatexCompileEnvelope(
      rootId,
      envelope,
      options?.compiledGeneration,
    );
  }
  if (!envelope.success || !envelope.pdfBytes) {
    throw new Error(envelope.error ?? "Compilation failed");
  }
  return envelope.pdfBytes;
}
