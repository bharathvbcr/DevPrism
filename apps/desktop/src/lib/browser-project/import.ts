import { unzip } from "fflate";
import {
  BROWSER_MAX_ENTRIES,
  BROWSER_MAX_TOTAL_BYTES,
  browserRootPath,
  deriveProjectNameFromGitUrl,
  isTexFileName,
  safeZipRelativePath,
  sanitizeProjectName,
  singleRootPrefix,
  validateGitBranch,
  validateGitUrl,
  type ImportedProject,
} from "./constants";
import {
  mkdirOpfs,
  opfsContainsTex,
  removeOpfsProject,
  uniqueOpfsProjectId,
  writeOpfsFile,
} from "./opfs-store";

function stripWrapperPrefix(relative: string, prefix: string | null): string {
  if (!prefix) return relative;
  const normalized = relative.replace(/^\/+/, "");
  if (normalized === prefix) return "";
  const withSlash = `${prefix}/`;
  return normalized.startsWith(withSlash)
    ? normalized.slice(withSlash.length)
    : relative;
}

async function extractZipEntriesToOpfs(
  projectId: string,
  entries: Record<string, Uint8Array>,
): Promise<void> {
  const names = Object.keys(entries);
  if (names.length > BROWSER_MAX_ENTRIES) {
    throw new Error(
      `Archive has too many entries (${names.length}); refusing to extract.`,
    );
  }
  const strip = singleRootPrefix(names);
  let totalBytes = 0;

  for (const [rawName, data] of Object.entries(entries)) {
    if (rawName.includes("__MACOSX")) continue;
    const safe = safeZipRelativePath(rawName);
    if (!safe) continue;
    const relative = stripWrapperPrefix(safe, strip);
    if (!relative) continue;

    totalBytes += data.byteLength;
    if (totalBytes > BROWSER_MAX_TOTAL_BYTES) {
      throw new Error("Archive is too large to import.");
    }

    if (relative.endsWith("/")) {
      await mkdirOpfs(projectId, relative.replace(/\/+$/, ""));
      continue;
    }

    await writeOpfsFile(projectId, relative, data);
  }
}

export async function importZipFile(file: File): Promise<ImportedProject> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  let entries: Record<string, Uint8Array>;
  try {
    entries = await new Promise((resolve, reject) => {
      unzip(buffer, (err, data) => {
        if (err) reject(err);
        else resolve(data);
      });
    });
  } catch {
    throw new Error("Not a valid zip archive.");
  }

  const stem = file.name.replace(/\.zip$/i, "") || "latex-project";
  const name = sanitizeProjectName(stem);
  const projectId = await uniqueOpfsProjectId(name);

  try {
    await extractZipEntriesToOpfs(projectId, entries);
    if (!(await opfsContainsTex(projectId))) {
      throw new Error(
        "The archive does not contain any LaTeX (.tex) or Typst (.typ) files.",
      );
    }
  } catch (err) {
    await removeOpfsProject(projectId).catch(() => {});
    throw err;
  }

  return {
    path: browserRootPath("opfs", projectId),
    name: projectId,
  };
}

export async function importLooseFiles(
  files: Array<File | { file: File; relativePath: string }>,
): Promise<ImportedProject> {
  if (files.length === 0) {
    throw new Error("Nothing to import.");
  }

  const normalized = files.map((item) => {
    if (item instanceof File) {
      return {
        relativePath: (item.webkitRelativePath || item.name).replace(
          /^\/+/,
          "",
        ),
        data: null as Uint8Array | null,
        file: item,
      };
    }
    return {
      relativePath: item.relativePath.replace(/^\/+/, ""),
      data: null as Uint8Array | null,
      file: item.file,
    };
  });

  const tex = normalized.find((f) =>
    isTexFileName(f.relativePath.split("/").pop() ?? ""),
  );
  if (!tex) {
    throw new Error(
      "Drop at least one LaTeX (.tex) or Typst (.typ) file to create a project.",
    );
  }

  const texName = tex.relativePath.split("/").pop() ?? tex.relativePath;
  const isTypst = texName.toLowerCase().endsWith(".typ");
  const defaultStem = isTypst ? "typst-project" : "latex-project";
  const rawStem = texName.replace(/\.(tex|ltx|typ)$/i, "") || defaultStem;
  const stem =
    rawStem.toLowerCase() === "main" || rawStem.toLowerCase() === "document"
      ? defaultStem
      : rawStem;
  const name = sanitizeProjectName(stem);
  const projectId = await uniqueOpfsProjectId(name);

  let entriesLeft = BROWSER_MAX_ENTRIES;
  let bytesLeft = BROWSER_MAX_TOTAL_BYTES;

  try {
    for (const entry of normalized) {
      if (!entry.relativePath || entry.relativePath.includes("..")) continue;
      if (entriesLeft === 0) {
        throw new Error("Too many files to import.");
      }
      entriesLeft -= 1;
      const data = entry.data ?? new Uint8Array(await entry.file.arrayBuffer());
      if (data.byteLength > bytesLeft) {
        throw new Error("The dropped files are too large to import.");
      }
      bytesLeft -= data.byteLength;
      await writeOpfsFile(projectId, entry.relativePath, data);
    }

    if (!(await opfsContainsTex(projectId))) {
      throw new Error(
        "The dropped files do not contain any LaTeX (.tex) or Typst (.typ) files.",
      );
    }
  } catch (err) {
    await removeOpfsProject(projectId).catch(() => {});
    throw err;
  }

  return {
    path: browserRootPath("opfs", projectId),
    name: projectId,
  };
}

export function buildBrowserGitArchiveUrl(
  rawUrl: string,
  branch?: string,
): { archiveUrl: string; defaultName: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) return null;

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  if (!owner || !repo) return null;

  const trimmedBranch = branch?.trim();
  if (host === "github.com" || host === "www.github.com") {
    const refPath = trimmedBranch
      ? `refs/heads/${encodeURIComponent(trimmedBranch)}`
      : "HEAD";
    return {
      archiveUrl: `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${refPath}`,
      defaultName: sanitizeProjectName(repo),
    };
  }

  if (host === "gitlab.com" || host === "www.gitlab.com") {
    const projectPath = segments
      .map((seg, idx) =>
        idx === segments.length - 1 ? seg.replace(/\.git$/i, "") : seg,
      )
      .join("/");
    const query = trimmedBranch
      ? `?sha=${encodeURIComponent(trimmedBranch)}`
      : "";
    return {
      archiveUrl: `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectPath)}/repository/archive.zip${query}`,
      defaultName: sanitizeProjectName(
        segments[segments.length - 1].replace(/\.git$/i, ""),
      ),
    };
  }

  return null;
}

export async function cloneGitRepositoryInBrowser(options: {
  url: string;
  branch?: string;
  projectName?: string;
}): Promise<ImportedProject> {
  const urlError = validateGitUrl(options.url);
  if (urlError) {
    throw new Error(urlError);
  }
  const branchError = validateGitBranch(options.branch ?? "");
  if (branchError) {
    throw new Error(branchError);
  }

  const trimmedUrl = options.url.trim();
  const target = buildBrowserGitArchiveUrl(trimmedUrl, options.branch);
  if (!target) {
    throw new Error(
      "Browser mode only supports public GitHub or GitLab HTTPS repositories. Download a .zip archive and use Import ZIP Archive, or use the DevPrism desktop app for SSH and private repositories.",
    );
  }

  let response: Response;
  try {
    response = await fetch(target.archiveUrl);
  } catch {
    throw new Error(
      "Could not fetch this repository directly in the browser (blocked by CORS or network error). Download the repository as a .zip and use Import ZIP Archive, or use the DevPrism desktop app.",
    );
  }

  if (!response.ok) {
    throw new Error(
      `Could not download repository archive (HTTP ${response.status}). For private repositories or custom branches, download a .zip archive or use the DevPrism desktop app.`,
    );
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  let entries: Record<string, Uint8Array>;
  try {
    entries = await new Promise((resolve, reject) => {
      unzip(buffer, (err, data) => {
        if (err) reject(err);
        else resolve(data);
      });
    });
  } catch {
    throw new Error(
      "Downloaded archive was not a valid .zip file. Download the repository as a .zip and use Import ZIP Archive, or use the DevPrism desktop app.",
    );
  }

  const chosenName = options.projectName?.trim()
    ? sanitizeProjectName(options.projectName.trim())
    : deriveProjectNameFromGitUrl(trimmedUrl) || target.defaultName;
  const projectId = await uniqueOpfsProjectId(chosenName);

  try {
    await extractZipEntriesToOpfs(projectId, entries);
    if (!(await opfsContainsTex(projectId))) {
      throw new Error(
        "The repository does not contain any LaTeX (.tex) or Typst (.typ) files.",
      );
    }
  } catch (err) {
    await removeOpfsProject(projectId).catch(() => {});
    throw err;
  }

  return {
    path: browserRootPath("opfs", projectId),
    name: projectId,
  };
}
