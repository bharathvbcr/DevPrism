import { invoke } from "@tauri-apps/api/core";
import { useDocumentStore, getPdfBytes } from "@/stores/document-store";
import { resolveCompileTarget } from "@/lib/compile-targets";
import { usePersonalizationStore } from "@/stores/personalization-store";
import { useSettingsStore, type CompileOptions } from "@/stores/settings-store";
import { recordPersonalizationEvent } from "@/lib/personalization";
import { createLogger } from "@/lib/debug/logger";
import { parseCompileErrorLine } from "@/lib/ai-assist";

const log = createLogger("latex");

/** Extract a human-readable error message from an unknown catch value. */
export function formatCompileError(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Compilation failed";
}

/**
 * True when the backend skipped this build because a newer compile for the
 * same project was requested (compile cancellation). These are not failures:
 * the UI must stay quiet instead of flashing an error banner.
 */
export function isSupersededCompile(error: unknown): boolean {
  const message = formatCompileError(error);
  // The backend wraps the marker in `Compilation failed (<backend>)\n\n…`
  // before it crosses IPC, so this has to match anywhere in the string. A
  // `startsWith` here let every superseded build surface as a hard failure.
  return (
    message.includes("Compilation superseded") ||
    message.includes("was cancelled")
  );
}

export interface ParsedCompileError {
  message: string;
  file?: string;
  line?: number | null;
}

/** Split a compile log into structured errors (file, line, message). */
export function parseCompileErrors(
  errorText: string,
  defaultFile?: string,
): ParsedCompileError[] {
  const chunks = [
    ...new Set(
      errorText
        .split(/\s*!\s*/)
        .map((s) => s.trim())
        .filter(
          (s) =>
            s.length > 0 &&
            !/^Compilation failed/i.test(s) &&
            s !== "Compilation failed",
        ),
    ),
  ];
  if (chunks.length === 0 && errorText.trim()) {
    chunks.push(errorText.trim());
  }
  return chunks.map((chunk) => {
    const fileRef = chunk.match(/(?:^|\n)\.?\/?([\w./-]+\.tex):(\d+):/m);
    const file = fileRef?.[1] ?? defaultFile;
    const fileLine = fileRef ? Number.parseInt(fileRef[2], 10) : null;
    const lineFromL = parseCompileErrorLine(chunk);
    const line =
      fileLine && Number.isFinite(fileLine) ? fileLine : (lineFromL ?? null);
    const firstLine = chunk
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^l\.\d+/.test(l));
    const message =
      firstLine?.replace(/^LaTeX Error:\s*/i, "").trim() ||
      chunk.split("\n")[0]?.trim() ||
      chunk.trim();
    return { message, file, line };
  });
}

/** Format parsed compile errors for agent handoff (Fix with AI). */
export function formatCompileErrorsForPrompt(
  errors: ParsedCompileError[],
  mainFile?: string,
): string {
  const header = mainFile
    ? `[Compilation errors in ${mainFile}]`
    : `[Compilation errors]`;
  const lines = errors.map((e) => {
    if (e.file && e.line) return `- ${e.file}:${e.line} — ${e.message}`;
    if (e.line) return `- line ${e.line} — ${e.message}`;
    return `- ${e.message}`;
  });
  return `${header}\n${lines.join("\n")}\n\nFix these LaTeX compilation errors. Read the failing lines with offset/limit, then apply edits.`;
}

/** Build a Fix-with-AI prompt from the current compile error state. */
export function buildCompileFixPrompt(): string | null {
  const doc = useDocumentStore.getState();
  if (!doc.compileError || !doc.projectRoot) return null;

  const pinnedRoot =
    useSettingsStore.getState().compileRootByProject[doc.projectRoot];
  const target = resolveCompileTarget(doc.activeFileId, doc.files, pinnedRoot);
  const mainFile = target?.targetPath;
  const parsed = parseCompileErrors(doc.compileError, mainFile);
  if (parsed.length === 0) return null;
  return formatCompileErrorsForPrompt(parsed, mainFile);
}

/** Build a compile-status block for agent system prompts. */
export function buildCompileStateContext(): string | null {
  const doc = useDocumentStore.getState();
  if (!doc.projectRoot || doc.files.length === 0) return null;

  const pinnedRoot =
    useSettingsStore.getState().compileRootByProject[doc.projectRoot];
  const target = resolveCompileTarget(doc.activeFileId, doc.files, pinnedRoot);
  if (!target) return null;

  const { rootId, targetPath } = target;

  if (doc.isCompiling) {
    return `## COMPILE STATUS\nA compile is currently running for \`${targetPath}\`.`;
  }

  const cachedError = doc.compileErrorCache.get(rootId) ?? doc.compileError;
  const hasPdf = Boolean(getPdfBytes(rootId));
  const lastGen = doc.lastCompiledGenerations.get(rootId);
  // A PDF with no recorded generation is not known-fresh: it was built before
  // generations were tracked for this root, or from a build that could not be
  // attributed to one. Treating that as current is how an agent gets told a
  // stale PDF succeeded.
  const unattributed = hasPdf && lastGen === undefined;
  const stale =
    hasPdf && (lastGen === undefined || doc.contentGeneration !== lastGen);

  if (cachedError) {
    const parsed = parseCompileErrors(cachedError, targetPath);
    const summary =
      parsed[0]?.file && parsed[0]?.line
        ? `${parsed[0].file}:${parsed[0].line} — ${parsed[0].message}`
        : (parsed[0]?.message ?? cachedError.split("\n")[0]?.slice(0, 240));
    const extra = parsed.length > 1 ? ` (+${parsed.length - 1} more)` : "";
    return `## COMPILE STATUS\nLast compile of \`${targetPath}\` **failed**.\nPrimary error: ${summary}${extra}\nUse Compile or Read the cited file/line before editing.`;
  }

  if (hasPdf && !stale) {
    const pages = doc.compiledPageCounts.get(rootId);
    const pageNote = pages ? ` (${pages} pages)` : "";
    return `## COMPILE STATUS\nLast compile of \`${targetPath}\` **succeeded**${pageNote}.`;
  }

  if (unattributed) {
    return `## COMPILE STATUS\n\`${targetPath}\` has a PDF from an earlier build, but it **cannot be matched to the current source**. Run Compile before relying on it.`;
  }

  if (hasPdf && stale) {
    return `## COMPILE STATUS\n\`${targetPath}\` compiled earlier but the project has **edits not yet recompiled**. Run Compile to verify.`;
  }

  return `## COMPILE STATUS\nNo successful compile recorded yet for \`${targetPath}\`.`;
}

export type LatexDiagnosticSeverity = "error" | "warning" | "bad_box";

export interface LatexDiagnostic {
  severity: LatexDiagnosticSeverity;
  file: string | null;
  line: number | null;
  column: number | null;
  message: string;
  raw?: string | null;
}

export interface LatexLogChunkEvent {
  compile_id: number;
  project_dir: string;
  main_file: string;
  stream: string;
  text: string;
  reset: boolean;
}

export interface LatexCompileEnvelope {
  compileId: number;
  success: boolean;
  pdfBytes: Uint8Array | null;
  error: string | null;
  report: LatexBuildReport;
  diagnostics: LatexDiagnostic[];
  rawLog: string;
  superseded: boolean;
}

interface RawLatexCompileEnvelope {
  compile_id: number;
  success: boolean;
  pdf_base64: string | null;
  error: string | null;
  report: RawLatexBuildReport;
  diagnostics: LatexDiagnostic[];
  raw_log: string;
  superseded: boolean;
}

/** Decode a standard base64 string into a Uint8Array without JSON byte-array bloat. */
export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeBuildReport(
  raw?: RawLatexBuildReport | null,
): LatexBuildReport {
  return {
    engine: raw?.engine ?? "Tectonic (XeTeX)",
    requestedEngine: raw?.requested_engine ?? null,
    pages: raw?.pages ?? null,
    fidelity: raw?.fidelity ?? [],
  };
}

export async function compileLatex(
  projectDir: string,
  mainFile: string = "main.tex",
  backend: boolean | CompileOptions = false,
): Promise<LatexCompileEnvelope> {
  const options: CompileOptions =
    typeof backend === "boolean"
      ? { useTexlive: backend, texEngine: null, texliveYear: null }
      : backend;
  const backendLabel = options.useTexlive
    ? `texlive/${options.texEngine ?? "infer"}${options.texliveYear ? ` ${options.texliveYear}` : ""}`
    : "tectonic";
  log.info(`Compiling ${mainFile} (backend: ${backendLabel})`);
  const start = performance.now();
  const args: {
    projectDir: string;
    mainFile: string;
    useTexlive: boolean;
    texEngine?: CompileOptions["texEngine"];
    texliveYear?: number;
  } = {
    projectDir,
    mainFile,
    useTexlive: options.useTexlive,
  };
  // Omit the engine when the caller only asked for "TeX Live": the backend
  // then infers pdfLaTeX vs XeLaTeX from the source instead of forcing one.
  if (options.texEngine) args.texEngine = options.texEngine;
  if (options.texliveYear != null) args.texliveYear = options.texliveYear;
  const raw = await invoke<RawLatexCompileEnvelope>("compile_latex", args);

  const pdfBytes = raw.pdf_base64
    ? decodeBase64ToUint8Array(raw.pdf_base64)
    : null;
  const envelope: LatexCompileEnvelope = {
    compileId: raw.compile_id ?? 0,
    success: Boolean(raw.success && pdfBytes),
    pdfBytes,
    error: raw.error ?? null,
    report: normalizeBuildReport(raw.report),
    diagnostics: Array.isArray(raw.diagnostics) ? raw.diagnostics : [],
    rawLog: typeof raw.raw_log === "string" ? raw.raw_log : "",
    superseded: Boolean(raw.superseded),
  };

  log.info(
    `Compiled ${mainFile} in ${(performance.now() - start).toFixed(0)}ms (${
      pdfBytes ? `${(pdfBytes.byteLength / 1024).toFixed(0)} KB` : "no PDF"
    }, ${envelope.diagnostics.length} diagnostics)`,
  );

  // Hook into personalization store to increment compiled document class
  if (envelope.success) {
    try {
      const docState = useDocumentStore.getState();
      const file = docState.files.find((f) => f.relativePath === mainFile);
      if (file?.content) {
        const match = file.content.match(
          /\\documentclass(?:\[[^\]]*\])?\{([^}]+)\}/,
        );
        if (match?.[1]) {
          const personalizationState = usePersonalizationStore.getState();
          personalizationState.incrementDocumentClass(match[1]);
          recordPersonalizationEvent("document_class_compiled", {
            docClass: match[1],
          });
        }
      }
    } catch (_e) {
      // Ignore any error in personalization hook
    }
  }

  return envelope;
}

export interface TexliveInstall {
  year: number;
  binDir: string;
  engines: string[];
}

export interface TexliveStatus {
  /** Whether the system-default TeX Live has any engine. */
  available: boolean;
  engines: string[];
  /** `--version` banner of the system-default engine. */
  version: string | null;
  /** TeX Live year of the system-default engine. */
  year: number | null;
  /** Year-versioned installs found on disk, newest first. */
  installs: TexliveInstall[];
}

export async function detectTexlive(): Promise<TexliveStatus> {
  return invoke<TexliveStatus>("detect_texlive");
}

/** One reason a build can paginate differently from another toolchain. */
export interface LatexFidelityNote {
  code: string;
  message: string;
}

/** What the last compile of a project actually did. */
export interface LatexBuildReport {
  /** Engine that typeset the document, e.g. "Tectonic (XeTeX)". */
  engine: string;
  /** Engine the document asked for via `% !TEX program`, if any. */
  requestedEngine: string | null;
  /** Pages in the produced PDF, as reported by the engine. */
  pages: number | null;
  fidelity: LatexFidelityNote[];
}

/** Raw shape returned by Rust (serde keeps snake_case field names). */
interface RawLatexBuildReport {
  engine: string;
  requested_engine: string | null;
  pages: number | null;
  fidelity: LatexFidelityNote[];
}

/**
 * Why this build may not match Overleaf: the bundled engine is XeTeX, most other
 * toolchains default to pdfLaTeX, and the two break lines differently. Returns
 * `null` when the project has not been compiled yet.
 */
export async function getLatexBuildReport(
  projectDir: string,
): Promise<LatexBuildReport | null> {
  try {
    const raw = await invoke<RawLatexBuildReport | null>("latex_build_report", {
      projectDir,
    });
    if (!raw) return null;
    return {
      engine: raw.engine,
      requestedEngine: raw.requested_engine,
      pages: raw.pages,
      fidelity: raw.fidelity ?? [],
    };
  } catch (error) {
    // Diagnostics must never break a successful compile.
    log.warn(`Failed to read build report: ${formatCompileError(error)}`);
    return null;
  }
}

export interface SynctexResult {
  file: string;
  line: number;
  column: number;
}

export interface SynctexForwardResult {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function synctexEdit(
  projectDir: string,
  page: number,
  x: number,
  y: number,
): Promise<SynctexResult | null> {
  try {
    const result = await invoke<SynctexResult>("synctex_edit", {
      projectDir,
      page,
      x,
      y,
    });
    if (result)
      log.debug(`SyncTeX: page ${page} → ${result.file}:${result.line}`);
    return result;
  } catch (err) {
    log.debug("SyncTeX lookup failed", { page, error: String(err) });
    return null;
  }
}

export async function synctexForward(
  projectDir: string,
  file: string,
  line: number,
  column: number = 0,
): Promise<SynctexForwardResult | null> {
  try {
    const result = await invoke<SynctexForwardResult>("synctex_forward", {
      projectDir,
      file,
      line,
      column,
    });
    if (result) {
      log.debug(
        `SyncTeX forward: ${file}:${line} → page ${result.page} (${result.x}, ${result.y})`,
      );
    }
    return result;
  } catch (err) {
    log.debug("SyncTeX forward failed", { file, line, error: String(err) });
    return null;
  }
}
