export const BROWSER_MAX_ENTRIES = 20_000;
export const BROWSER_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export const OPFS_SCHEME = "opfs://";
export const FSA_SCHEME = "fsa://";
export const BROWSER_FILE_SCHEME = "browser-file://";

export interface ImportedProject {
  path: string;
  name: string;
}

export type ProjectImportFormat = "latex" | "typst";

export interface ZipProjectInspection {
  suggestedName: string;
  format: ProjectImportFormat;
  entryFile: string;
  fileCount: number;
  totalBytes: number;
  texCount: number;
  typstCount: number;
}

export function sanitizeProjectName(raw: string): string {
  const cleaned = raw
    .split("")
    .map((c) => {
      if ('/\\:*?"<>|\0'.includes(c) || c.charCodeAt(0) < 32) return "-";
      return c;
    })
    .join("");
  const trimmed = cleaned
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  return trimmed.length > 0 ? trimmed : "latex-project";
}

export function isBrowserProjectPath(path: string): boolean {
  return path.startsWith(OPFS_SCHEME) || path.startsWith(FSA_SCHEME);
}

export function browserJoin(...parts: string[]): string {
  const normalized = parts
    .filter(Boolean)
    .map((p, i) => {
      let s = p.replace(/\\/g, "/");
      if (i > 0) s = s.replace(/^\/+/, "");
      return s.replace(/\/+$/, "");
    })
    .join("/");
  return normalized.replace(/\/+/g, "/");
}

export function parseBrowserRoot(path: string): {
  scheme: "opfs" | "fsa";
  id: string;
} | null {
  if (path.startsWith(OPFS_SCHEME)) {
    const id = path.slice(OPFS_SCHEME.length).split("/")[0];
    return id ? { scheme: "opfs", id } : null;
  }
  if (path.startsWith(FSA_SCHEME)) {
    const id = path.slice(FSA_SCHEME.length).split("/")[0];
    return id ? { scheme: "fsa", id } : null;
  }
  return null;
}

export function browserRootPath(scheme: "opfs" | "fsa", id: string): string {
  return `${scheme === "opfs" ? OPFS_SCHEME : FSA_SCHEME}${id}`;
}

export function relativeFromBrowserAbsolute(
  rootPath: string,
  absolutePath: string,
): string {
  const prefix = rootPath.endsWith("/") ? rootPath : `${rootPath}/`;
  if (!absolutePath.startsWith(prefix)) {
    throw new Error(`Path is outside project root: ${absolutePath}`);
  }
  return absolutePath.slice(prefix.length);
}

/** If every entry lives under one common top-level directory, return that name. */
export function singleRootPrefix(names: string[]): string | null {
  let root: string | null = null;
  let sawChild = false;

  for (const raw of names) {
    const name = raw.replace(/^\/+/, "");
    if (!name) continue;
    const top = name.split("/")[0] ?? "";
    if (!top || top === "__MACOSX") continue;
    if (root === null) root = top;
    else if (root !== top) return null;
    if (name.length > top.length) sawChild = true;
  }

  return root && sawChild ? root : null;
}

/** Reject zip-slip paths inside an archive entry name. */
export function safeZipRelativePath(raw: string): string | null {
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) return null;
  const segments = normalized.split("/");
  if (segments.some((s) => s === "..")) return null;
  return normalized;
}

export function isTexFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".tex") || lower.endsWith(".ltx") || lower.endsWith(".typ")
  );
}

export function isTypstFileName(name: string): boolean {
  return name.toLowerCase().endsWith(".typ");
}

function entryFilePriority(relPath: string): [number, number, string] {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const depth = (normalized.match(/\//g) ?? []).length;
  const lower = normalized.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  let rank = 4;
  if (depth === 0) {
    if (base === "main.typ" || base === "main.tex" || base === "main.ltx") {
      rank = 0;
    } else if (
      base === "document.typ" ||
      base === "document.tex" ||
      base === "paper.typ" ||
      base === "paper.tex" ||
      base === "thesis.typ" ||
      base === "thesis.tex"
    ) {
      rank = 1;
    } else {
      rank = 2;
    }
  } else if (
    base === "main.typ" ||
    base === "main.tex" ||
    base === "main.ltx"
  ) {
    rank = 3;
  }
  return [rank, depth, lower];
}

export function detectProjectFormatFromFiles(relativePaths: string[]): {
  format: ProjectImportFormat;
  entryFile: string;
  texCount: number;
  typstCount: number;
} | null {
  let texCount = 0;
  let typstCount = 0;
  const candidates: string[] = [];

  for (const raw of relativePaths) {
    const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    const base = normalized.split("/").pop() ?? "";
    if (!base) continue;
    if (isTypstFileName(base)) {
      typstCount += 1;
      candidates.push(normalized);
    } else if (isTexFileName(base)) {
      texCount += 1;
      candidates.push(normalized);
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const [ra, da, la] = entryFilePriority(a);
    const [rb, db, lb] = entryFilePriority(b);
    if (ra !== rb) return ra - rb;
    if (da !== db) return da - db;
    return la.localeCompare(lb);
  });

  const entryFile = candidates[0];
  return {
    format: isTypstFileName(entryFile) ? "typst" : "latex",
    entryFile,
    texCount,
    typstCount,
  };
}

export function validateGitUrlClient(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter a Git repository URL.";
  if (trimmed.startsWith("-")) return "Invalid Git repository URL.";
  if (/\s/.test(trimmed)) {
    return "Git repository URL must not contain whitespace.";
  }
  if (/^(https?|ssh):\/\//i.test(trimmed)) {
    const rest = trimmed.replace(/^(https?|ssh):\/\//i, "");
    if (!rest || rest.startsWith("/")) {
      return "Git repository URL is missing a host.";
    }
    return null;
  }
  if (trimmed.startsWith("git@")) {
    const rest = trimmed.slice(4);
    const colonIdx = rest.indexOf(":");
    if (colonIdx <= 0) {
      return "SSH Git URL must use the format git@host:owner/repo.git.";
    }
    const host = rest.slice(0, colonIdx);
    const repoPath = rest.slice(colonIdx + 1);
    if (!host || !repoPath || host.includes("/")) {
      return "SSH Git URL must use the format git@host:owner/repo.git.";
    }
    return null;
  }
  return "Unsupported Git URL scheme. Use https://, http://, ssh://, or git@host:owner/repo.git.";
}

export function repoNameFromGitUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  const segment = trimmed.split(/[/:]/).pop() ?? "git-project";
  const stripped = segment.replace(/\.git$/i, "");
  return stripped ? sanitizeProjectName(stripped) : "git-project";
}
