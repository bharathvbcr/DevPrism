export const BROWSER_MAX_ENTRIES = 20_000;
export const BROWSER_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export const OPFS_SCHEME = "opfs://";
export const FSA_SCHEME = "fsa://";
export const BROWSER_FILE_SCHEME = "browser-file://";

export interface ImportedProject {
  path: string;
  name: string;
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
  const filtered = parts.filter(Boolean);
  if (filtered.length === 0) return "";
  const [first, ...rest] = filtered;
  const schemeMatch = first.match(/^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i);
  if (schemeMatch) {
    const [, scheme, firstRest] = schemeMatch;
    const segments = [
      firstRest.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
      ...rest.map((p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")),
    ].filter(Boolean);
    return `${scheme}${segments.join("/")}`;
  }
  const normalized = filtered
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

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127 || /\s/.test(value[i])) {
      return true;
    }
  }
  return false;
}

/** Validate a Git repository URL (`https://`, `http://`, `ssh://`, or `git@`). Returns an error message or null. */
export function validateGitUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Enter a Git repository URL.";
  }
  if (trimmed.startsWith("-") || hasWhitespaceOrControl(trimmed)) {
    return "Invalid Git repository URL. Remove whitespace or invalid characters.";
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("https://") ||
    lower.startsWith("http://") ||
    lower.startsWith("ssh://")
  ) {
    const rest = trimmed.slice(trimmed.indexOf("://") + 3);
    if (!rest || !rest.includes("/")) {
      return "Enter a full repository URL including owner and repository name.";
    }
    return null;
  }

  if (trimmed.startsWith("git@")) {
    const rest = trimmed.slice(4);
    const colon = rest.indexOf(":");
    if (colon <= 0 || colon === rest.length - 1) {
      return "Enter a valid SSH Git URL (e.g. git@github.com:user/repo.git).";
    }
    return null;
  }

  return "Unsupported Git URL. Use an https://, http://, ssh://, or git@ repository URL.";
}

/** Validate an optional Git branch name. Returns an error message or null. */
export function validateGitBranch(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("-") || hasWhitespaceOrControl(trimmed)) {
    return "Invalid Git branch name.";
  }
  return null;
}

/** Derive a suggested project folder name from a Git repository URL. */
export function deriveProjectNameFromGitUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const segment = trimmed.split(/[/:]/).pop() ?? "";
  const withoutGit = segment.replace(/\.git$/i, "");
  if (!withoutGit.trim()) return "";
  return sanitizeProjectName(withoutGit);
}
