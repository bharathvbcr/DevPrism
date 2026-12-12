import type { CompileEngineKind } from "@/lib/compile-targets";
import { compileLatex } from "@/lib/latex-compiler";
import type { CompileOptions } from "@/stores/settings-store";
import {
  clearTypstDiagnostics,
  isTypstCompileErrorResponse,
  setTypstDiagnostics,
  type TypstCompileErrorResponse,
  type TypstDiagnostic,
} from "@/lib/typst-diagnostics";
import { compileTypstProject } from "@/lib/typst-project";

/**
 * Format Typst diagnostics the way the error banner and the AI "fix this"
 * prompt expect: `file:line — message`, most important first.
 */
export function formatTypstErrors(error: TypstCompileErrorResponse): string {
  if (error.errors.length === 0) return error.message || "Compile failed";
  return error.errors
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
): Promise<Uint8Array> {
  if (engine === "typst") {
    clearTypstDiagnostics();
    try {
      const bytes = await compileTypstProject(projectRoot, targetPath);
      if (bytes.byteLength === 0) {
        throw new Error("Typst compilation returned empty PDF");
      }
      return bytes;
    } catch (error) {
      if (isTypstCompileErrorResponse(error)) {
        const byFile = new Map<string, TypstDiagnostic[]>();
        for (const diag of [
          ...(error.errors ?? []),
          ...(error.warnings ?? []),
        ]) {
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
        throw new Error(formatTypstErrors(error));
      }
      throw error;
    }
  }
  clearTypstDiagnostics();
  return compileLatex(projectRoot, targetPath, backend);
}
