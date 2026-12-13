import {
  parseDocumentOutline,
  type DocumentLanguage,
} from "@/lib/outline-parser";

export const DEFAULT_MAX_SEARCH_MATCHES = 2_000;
export const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_INCLUDE_DEPTH = 64;

export interface ProjectSearchRequest {
  projectRoot: string;
  query: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  isRegex?: boolean;
  extensions?: string[];
  dirtyBuffers?: Record<string, string>;
  maxMatches?: number;
  maxFileSizeBytes?: number;
}

export interface SearchMatch {
  line: number;
  column: number;
  lineText: string;
  matchStart: number;
  matchEnd: number;
}

export interface FileMatchGroup {
  relativePath: string;
  matches: SearchMatch[];
}

export interface ProjectSearchResponse {
  groups: FileMatchGroup[];
  totalMatches: number;
  totalFilesMatched: number;
  indexedFileCount: number;
  truncated: boolean;
  durationMs: number;
}

export interface ProjectReplaceRequest {
  projectRoot: string;
  query: string;
  replacement: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  isRegex?: boolean;
  extensions?: string[];
  dirtyBuffers?: Record<string, string>;
  selectedFiles?: string[];
  dryRun?: boolean;
  maxFileSizeBytes?: number;
}

export interface ReplaceHunk {
  line: number;
  before: string;
  after: string;
}

export interface FileReplacePreview {
  relativePath: string;
  replacementCount: number;
  hunks: ReplaceHunk[];
}

export interface ProjectReplaceResponse {
  dryRun: boolean;
  files: FileReplacePreview[];
  totalReplacements: number;
  snapshotId: string | null;
  updatedContents: Record<string, string>;
}

export interface ProjectOutlineRequest {
  projectRoot: string;
  entryFile?: string;
  dirtyBuffers?: Record<string, string>;
}

export interface ProjectOutlineItem {
  id: string;
  title: string;
  level: number;
  line: number;
  pos: number;
  filePath: string;
  language: DocumentLanguage;
  includedFrom: string | null;
}

export interface ProjectOutlineResponse {
  entryFile: string;
  items: ProjectOutlineItem[];
  fileCount: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface BrowserSearchableFile {
  relativePath: string;
  absolutePath: string;
  type: string;
  content?: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordChar(ch: string): boolean {
  return /^[A-Za-z0-9_]$/.test(ch);
}

function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function normalizeExtensions(extensions?: string[]): string[] {
  if (!extensions || extensions.length === 0) return [];
  return extensions
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
}

function matchesExtension(relPath: string, normalizedExts: string[]): boolean {
  if (normalizedExts.length === 0) return true;
  const lower = relPath.toLowerCase();
  return normalizedExts.some((ext) => lower.endsWith(ext));
}

function buildSearchRegex(
  query: string,
  caseSensitive: boolean,
  wholeWord: boolean,
  isRegex: boolean,
): RegExp {
  if (!query) {
    throw new Error("Search query cannot be empty");
  }
  let pattern: string;
  if (isRegex) {
    pattern = wholeWord ? `\\b(?:${query})\\b` : query;
  } else {
    const escaped = escapeRegExp(query);
    if (wholeWord) {
      const lead = isWordChar(query[0] ?? "");
      const trail = isWordChar(query[query.length - 1] ?? "");
      pattern = `${lead ? "\\b" : ""}${escaped}${trail ? "\\b" : ""}`;
    } else {
      pattern = escaped;
    }
  }
  const flags = caseSensitive ? "g" : "gi";
  try {
    return new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(
      `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Browser-mode fallback for `search_project_text`.
 */
export function searchProjectTextInBrowser(
  request: ProjectSearchRequest,
  files: readonly BrowserSearchableFile[],
): ProjectSearchResponse {
  const started = performance.now();
  const dirtyMap = new Map<string, string>();
  if (request.dirtyBuffers) {
    for (const [k, v] of Object.entries(request.dirtyBuffers)) {
      dirtyMap.set(normalizeRelPath(k), v);
    }
  }

  const candidateMap = new Map<string, string>();
  for (const file of files) {
    if (file.type === "pdf" || file.type === "image") continue;
    const norm = normalizeRelPath(file.relativePath);
    const content = dirtyMap.get(norm) ?? file.content;
    if (content !== undefined) {
      candidateMap.set(norm, content);
    }
  }
  for (const [rel, content] of dirtyMap.entries()) {
    if (!candidateMap.has(rel)) {
      candidateMap.set(rel, content);
    }
  }

  const indexedFileCount = candidateMap.size;
  if (!request.query) {
    return {
      groups: [],
      totalMatches: 0,
      totalFilesMatched: 0,
      indexedFileCount,
      truncated: false,
      durationMs: Math.round(performance.now() - started),
    };
  }

  const regex = buildSearchRegex(
    request.query,
    Boolean(request.caseSensitive),
    Boolean(request.wholeWord),
    Boolean(request.isRegex),
  );
  const maxMatches = Math.max(
    1,
    request.maxMatches ?? DEFAULT_MAX_SEARCH_MATCHES,
  );
  const maxFileSize = request.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  const normalizedExts = normalizeExtensions(request.extensions);

  const sortedPaths = Array.from(candidateMap.keys()).sort();
  const groups: FileMatchGroup[] = [];
  let totalMatches = 0;
  let truncated = false;

  for (const relPath of sortedPaths) {
    if (!matchesExtension(relPath, normalizedExts)) continue;
    const content = candidateMap.get(relPath);
    if (content === undefined || content.length > maxFileSize) continue;

    const lines = content.split("\n");
    const fileMatches: SearchMatch[] = [];

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!.replace(/\r$/, "");
      regex.lastIndex = 0;
      let m: RegExpExecArray | null = regex.exec(lineText);
      while (m !== null) {
        if (totalMatches >= maxMatches) {
          truncated = true;
          break;
        }
        const matchLen = m[0].length;
        fileMatches.push({
          line: i + 1,
          column: m.index + 1,
          lineText,
          matchStart: m.index,
          matchEnd: m.index + matchLen,
        });
        totalMatches++;
        if (matchLen === 0) {
          regex.lastIndex++;
        }
        m = regex.exec(lineText);
      }
      if (truncated) break;
    }

    if (fileMatches.length > 0) {
      groups.push({ relativePath: relPath, matches: fileMatches });
    }
    if (truncated) break;
  }

  return {
    groups,
    totalMatches,
    totalFilesMatched: groups.length,
    indexedFileCount,
    truncated,
    durationMs: Math.round(performance.now() - started),
  };
}

/**
 * Browser-mode fallback for `replace_project_text`.
 */
export async function replaceProjectTextInBrowser(
  request: ProjectReplaceRequest,
  files: readonly BrowserSearchableFile[],
  writeFile: (absolutePath: string, content: string) => Promise<void>,
): Promise<ProjectReplaceResponse> {
  const dryRun = request.dryRun ?? true;
  const regex = buildSearchRegex(
    request.query,
    Boolean(request.caseSensitive),
    Boolean(request.wholeWord),
    Boolean(request.isRegex),
  );
  const normalizedExts = normalizeExtensions(request.extensions);
  const selectedSet = request.selectedFiles
    ? new Set(request.selectedFiles.map(normalizeRelPath))
    : null;
  const dirtyMap = new Map<string, string>();
  if (request.dirtyBuffers) {
    for (const [k, v] of Object.entries(request.dirtyBuffers)) {
      dirtyMap.set(normalizeRelPath(k), v);
    }
  }
  const maxFileSize = request.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;

  const sortedFiles = [...files]
    .filter((f) => f.type !== "pdf" && f.type !== "image")
    .sort((a, b) =>
      normalizeRelPath(a.relativePath).localeCompare(
        normalizeRelPath(b.relativePath),
      ),
    );

  const previews: FileReplacePreview[] = [];
  const updatedContents: Record<string, string> = {};
  let totalReplacements = 0;

  for (const file of sortedFiles) {
    const relPath = normalizeRelPath(file.relativePath);
    if (selectedSet && !selectedSet.has(relPath)) continue;
    if (!matchesExtension(relPath, normalizedExts)) continue;
    const original = dirtyMap.get(relPath) ?? file.content;
    if (original === undefined || original.length > maxFileSize) continue;

    const segments = original.split("\n");
    let replacementCount = 0;
    const hunks: ReplaceHunk[] = [];
    const rebuilt: string[] = [];

    for (let i = 0; i < segments.length; i++) {
      const raw = segments[i]!;
      const hasCr = raw.endsWith("\r");
      const line = hasCr ? raw.slice(0, -1) : raw;
      regex.lastIndex = 0;
      let countOnLine = 0;
      let m: RegExpExecArray | null = regex.exec(line);
      while (m !== null) {
        countOnLine++;
        if (m[0].length === 0) regex.lastIndex++;
        m = regex.exec(line);
      }

      if (countOnLine > 0) {
        replacementCount += countOnLine;
        regex.lastIndex = 0;
        const replaced = request.isRegex
          ? line.replace(regex, request.replacement)
          : line.replace(regex, () => request.replacement);
        hunks.push({ line: i + 1, before: line, after: replaced });
        rebuilt.push(hasCr ? `${replaced}\r` : replaced);
      } else {
        rebuilt.push(raw);
      }
    }

    if (replacementCount > 0) {
      totalReplacements += replacementCount;
      previews.push({
        relativePath: relPath,
        replacementCount,
        hunks,
      });
      if (!dryRun) {
        const nextContent = rebuilt.join("\n");
        await writeFile(file.absolutePath, nextContent);
        updatedContents[relPath] = nextContent;
      }
    }
  }

  return {
    dryRun,
    files: previews,
    totalReplacements,
    snapshotId: null,
    updatedContents,
  };
}

function detectLanguage(relPath: string): DocumentLanguage {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".typ")) return "typst";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  return "latex";
}

function resolveBrowserInclude(
  currentRel: string,
  rawTarget: string,
  language: DocumentLanguage,
  available: Map<string, string>,
): string | null {
  const target = rawTarget.trim().replace(/^["']|["']$/g, "");
  if (!target) return null;
  const lastSlash = currentRel.lastIndexOf("/");
  const parentDir = lastSlash >= 0 ? currentRel.slice(0, lastSlash) : "";
  const defaultExt = language === "typst" ? ".typ" : ".tex";
  const hasExt = /\.[A-Za-z0-9]+$/.test(target);

  const candidates: string[] = [];
  if (parentDir) {
    const joined = normalizeRelPath(`${parentDir}/${target}`);
    candidates.push(joined);
    if (!hasExt) candidates.push(`${joined}${defaultExt}`);
  }
  const rootCand = normalizeRelPath(target);
  candidates.push(rootCand);
  if (!hasExt) candidates.push(`${rootCand}${defaultExt}`);

  for (const c of candidates) {
    if (available.has(c)) return c;
  }
  return null;
}

/**
 * Browser-mode fallback for `get_project_outline` with multi-file include
 * traversal and circular include protection.
 */
export function getProjectOutlineInBrowser(
  request: ProjectOutlineRequest,
  files: readonly BrowserSearchableFile[],
): ProjectOutlineResponse {
  const contentMap = new Map<string, string>();
  for (const file of files) {
    if (file.content !== undefined) {
      contentMap.set(normalizeRelPath(file.relativePath), file.content);
    }
  }
  if (request.dirtyBuffers) {
    for (const [k, v] of Object.entries(request.dirtyBuffers)) {
      contentMap.set(normalizeRelPath(k), v);
    }
  }

  let entryFile = request.entryFile ? normalizeRelPath(request.entryFile) : "";
  if (!entryFile || !contentMap.has(entryFile)) {
    for (const pref of ["main.tex", "document.tex", "main.typ", "README.md"]) {
      if (contentMap.has(pref)) {
        entryFile = pref;
        break;
      }
    }
  }
  if (!entryFile) {
    const first = Array.from(contentMap.keys()).find((p) =>
      /\.(tex|ltx|typ|md)$/i.test(p),
    );
    entryFile = first ?? "";
  }
  if (!entryFile || !contentMap.has(entryFile)) {
    return {
      entryFile: "",
      items: [],
      fileCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
    };
  }

  const items: ProjectOutlineItem[] = [];
  const visiting = new Set<string>();
  const visitedFiles = new Set<string>();

  const traverse = (
    relPath: string,
    includedFrom: string | null,
    depth: number,
  ) => {
    if (depth > MAX_INCLUDE_DEPTH || visiting.has(relPath)) return;
    const content = contentMap.get(relPath);
    if (content === undefined) return;

    visiting.add(relPath);
    visitedFiles.add(relPath);

    const language = detectLanguage(relPath);
    const parsedHeadings = parseDocumentOutline(content, language);

    // Interleave headings and includes in line order.
    const includeRegex =
      language === "typst"
        ? /#include\s*"([^"]+)"/g
        : language === "latex"
          ? /\\(?:input|include|subfile)\s*\{([^}]+)\}/g
          : null;

    const includesByLine = new Map<number, string[]>();
    if (includeRegex) {
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line =
          language === "latex"
            ? lines[i]!.replace(/(?<!\\)%.*$/, "")
            : lines[i]!.replace(/(?<!:)\/\/.*$/, "");
        includeRegex.lastIndex = 0;
        let m: RegExpExecArray | null = includeRegex.exec(line);
        while (m !== null) {
          const target = m[1]?.trim();
          if (target) {
            const list = includesByLine.get(i + 1) ?? [];
            list.push(target);
            includesByLine.set(i + 1, list);
          }
          m = includeRegex.exec(line);
        }
      }
    }

    const events: Array<
      | { kind: "heading"; line: number; item: (typeof parsedHeadings)[number] }
      | { kind: "include"; line: number; target: string }
    > = [];
    for (const h of parsedHeadings) {
      events.push({ kind: "heading", line: h.line, item: h });
    }
    for (const [lineNum, targets] of includesByLine.entries()) {
      for (const target of targets) {
        events.push({ kind: "include", line: lineNum, target });
      }
    }
    events.sort((a, b) => a.line - b.line);

    for (const ev of events) {
      if (ev.kind === "heading") {
        items.push({
          id: `${relPath}:${ev.item.line}:${ev.item.pos}`,
          title: ev.item.title,
          level: ev.item.level,
          line: ev.item.line,
          pos: ev.item.pos,
          filePath: relPath,
          language,
          includedFrom,
        });
      } else {
        const resolved = resolveBrowserInclude(
          relPath,
          ev.target,
          language,
          contentMap,
        );
        if (resolved) {
          traverse(resolved, relPath, depth + 1);
        }
      }
    }

    visiting.delete(relPath);
  };

  traverse(entryFile, null, 0);

  return {
    entryFile,
    items,
    fileCount: visitedFiles.size,
    cacheHits: 0,
    cacheMisses: visitedFiles.size,
  };
}
