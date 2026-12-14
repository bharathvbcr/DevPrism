import {
  readTextFile,
  exists as tauriExists,
  mkdir,
  readFile,
  copyFile,
  remove,
  rename,
} from "@tauri-apps/plugin-fs";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { join as tauriJoin } from "@tauri-apps/api/path";
import { createLogger } from "@/lib/debug/logger";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  getProjectOutlineInBrowser,
  replaceProjectTextInBrowser,
  searchProjectTextInBrowser,
  type BrowserSearchableFile,
  type FileMatchGroup,
  type FileReplacePreview,
  type ProjectOutlineItem,
  type ProjectOutlineRequest,
  type ProjectOutlineResponse,
  type ProjectReplaceRequest,
  type ProjectReplaceResponse,
  type ProjectSearchRequest,
  type ProjectSearchResponse,
  type ReplaceHunk,
  type SearchMatch,
} from "./project-search";
import {
  browserJoin,
  isBrowserProjectPath,
} from "@/lib/browser-project/constants";
import {
  getStagedBrowserFile,
  isStagedBrowserFilePath,
} from "@/lib/browser-project/attachment-staging";
import {
  browserPathExists,
  getUniqueBrowserTargetName,
  mkdirBrowserPath,
  readBrowserFile,
  readBrowserImageAsDataUrl,
  readBrowserTextFile,
  removeBrowserPath,
  scanBrowserProjectFolder,
  writeBrowserFile,
  writeBrowserTextFile,
} from "@/lib/browser-project/browser-fs";
import {
  engineForFileType,
  getProjectFileType,
  isCompilableSource,
  isTextContent,
  shouldSkipProjectDirectory,
  LARGE_FILE_THRESHOLD,
  type FsProjectFile,
  type ProjectFileType,
  type ScanResult,
} from "./fs-shared";

const log = createLogger("fs");

export type {
  ProjectFileType,
  FsProjectFile,
  ScanResult,
  ProjectSearchRequest,
  ProjectSearchResponse,
  FileMatchGroup,
  SearchMatch,
  ProjectReplaceRequest,
  ProjectReplaceResponse,
  FileReplacePreview,
  ReplaceHunk,
  ProjectOutlineRequest,
  ProjectOutlineResponse,
  ProjectOutlineItem,
};
export {
  engineForFileType,
  getProjectFileType,
  isCompilableSource,
  isTextContent,
  shouldSkipProjectDirectory,
  LARGE_FILE_THRESHOLD,
};

export async function scanProjectFolder(rootPath: string): Promise<ScanResult> {
  if (isBrowserProjectPath(rootPath)) {
    return scanBrowserProjectFolder(rootPath);
  }

  // Single IPC round trip: the Rust side walks the tree and classifies files
  // with the same rules as fs-shared.ts. This avoids one readDir per
  // directory plus one stat per image, which dominated project-open time.
  const result = await invoke<ScanResult>("scan_project_folder", {
    rootPath,
  });
  log.info(
    `Scanned project: ${result.files.length} files, ${result.folders.length} folders`,
  );
  return result;
}

export async function readTexFileContent(
  absolutePath: string,
): Promise<string> {
  if (isBrowserProjectPath(absolutePath)) {
    return readBrowserTextFile(absolutePath);
  }
  return readTextFile(absolutePath);
}

export interface WriteFileOptions {
  expectedMtimeMs?: number;
  expectedSha256?: string;
  force?: boolean;
}

export interface WriteFileResult {
  mtimeMs?: number;
  sha256?: string;
}

export interface WriteConflictPayload {
  kind: "write_conflict";
  disk_content: string;
  disk_mtime_ms: number;
  disk_sha256: string;
}

interface RawWriteFileSuccess {
  mtime_ms: number;
  sha256: string;
}

export class WriteConflictError extends Error {
  readonly diskContent: string;
  readonly diskMtimeMs: number;
  readonly diskSha256: string;

  constructor(payload: WriteConflictPayload) {
    super("File was modified on disk since it was last loaded.");
    this.name = "WriteConflictError";
    this.diskContent = payload.disk_content;
    this.diskMtimeMs = payload.disk_mtime_ms;
    this.diskSha256 = payload.disk_sha256;
  }
}

function isWriteConflictPayload(value: unknown): value is WriteConflictPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kind === "write_conflict" &&
    typeof candidate.disk_content === "string" &&
    typeof candidate.disk_mtime_ms === "number" &&
    typeof candidate.disk_sha256 === "string"
  );
}

export function parseWriteConflictError(
  err: unknown,
): WriteConflictError | null {
  if (err instanceof WriteConflictError) return err;
  if (isWriteConflictPayload(err)) return new WriteConflictError(err);
  if (typeof err === "string") {
    try {
      const parsed: unknown = JSON.parse(err);
      if (isWriteConflictPayload(parsed)) {
        return new WriteConflictError(parsed);
      }
    } catch {
      return null;
    }
  }
  if (err instanceof Error) {
    try {
      const parsed: unknown = JSON.parse(err.message);
      if (isWriteConflictPayload(parsed)) {
        return new WriteConflictError(parsed);
      }
    } catch {
      return null;
    }
  }
  return null;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous SHA-256 (FIPS 180-4) hex digest matching Rust `sha2::Sha256`. */
export function computeSha256Hex(content: string): string {
  const bytes = new TextEncoder().encode(content);
  const bitLen = bytes.length * 8;
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 =
        ((w15 >>> 7) | (w15 << 25)) ^
        ((w15 >>> 18) | (w15 << 14)) ^
        (w15 >>> 3);
      const s1 =
        ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

export async function writeTexFileContent(
  absolutePath: string,
  content: string,
  options?: WriteFileOptions,
): Promise<WriteFileResult | void> {
  if (isBrowserProjectPath(absolutePath)) {
    const force = options?.force ?? options == null;
    if (
      !force &&
      options?.expectedSha256 &&
      (await browserPathExists(absolutePath))
    ) {
      const diskContent = await readBrowserTextFile(absolutePath);
      const diskSha256 = computeSha256Hex(diskContent);
      if (diskSha256 !== options.expectedSha256) {
        throw new WriteConflictError({
          kind: "write_conflict",
          disk_content: diskContent,
          disk_mtime_ms: Date.now(),
          disk_sha256: diskSha256,
        });
      }
    }
    await writeBrowserTextFile(absolutePath, content);
    return {
      mtimeMs: Date.now(),
      sha256: computeSha256Hex(content),
    };
  }

  const force = options?.force ?? options == null;
  try {
    const result = await invoke<RawWriteFileSuccess | undefined>(
      "write_file_if_unmodified",
      {
        path: absolutePath,
        content,
        expectedMtimeMs: options?.expectedMtimeMs ?? null,
        expectedSha256: options?.expectedSha256 ?? null,
        force,
      },
    );
    return {
      mtimeMs: result?.mtime_ms,
      sha256: result?.sha256,
    };
  } catch (err) {
    const conflict = parseWriteConflictError(err);
    if (conflict) {
      throw conflict;
    }
    throw err;
  }
}

export async function readImageAsDataUrl(
  absolutePath: string,
): Promise<string> {
  if (isBrowserProjectPath(absolutePath)) {
    return readBrowserImageAsDataUrl(absolutePath);
  }
  const data = await readFile(absolutePath);
  const ext = absolutePath.split(".").pop()?.toLowerCase() || "png";
  const mimeMap: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    webp: "image/webp",
  };
  const mime = mimeMap[ext] || "image/png";

  let binary = "";
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]!);
  }
  const base64 = btoa(binary);
  return `data:${mime};base64,${base64}`;
}

export function getAssetUrl(absolutePath: string): string {
  if (isBrowserProjectPath(absolutePath)) {
    return absolutePath;
  }
  return convertFileSrc(absolutePath);
}

export async function createFileOnDisk(
  rootPath: string,
  name: string,
  content: string,
): Promise<string> {
  const fullPath = await join(rootPath, name);
  const lastSep = Math.max(
    fullPath.lastIndexOf("/"),
    fullPath.lastIndexOf("\\"),
  );
  const parentDir = lastSep > 0 ? fullPath.substring(0, lastSep) : "";
  if (parentDir && !(await pathExists(parentDir))) {
    await mkdirPath(parentDir);
  }
  await writeTexFileContent(fullPath, content);
  return fullPath;
}

export async function getUniqueTargetName(
  rootPath: string,
  targetName: string,
): Promise<string> {
  if (isBrowserProjectPath(rootPath)) {
    return getUniqueBrowserTargetName(rootPath, targetName);
  }
  const fullPath = await join(rootPath, targetName);
  if (!(await pathExists(fullPath))) return targetName;

  const dotIndex = targetName.lastIndexOf(".");
  const slashIndex = targetName.lastIndexOf("/");
  const hasExt = dotIndex > slashIndex + 1;
  const baseName = hasExt ? targetName.slice(0, dotIndex) : targetName;
  const ext = hasExt ? targetName.slice(dotIndex) : "";

  for (let i = 1; i < 100; i++) {
    const candidate = `${baseName} (${i})${ext}`;
    const candidatePath = await join(rootPath, candidate);
    if (!(await pathExists(candidatePath))) return candidate;
  }
  return `${baseName} (${Date.now()})${ext}`;
}

export async function copyFileToProject(
  rootPath: string,
  sourcePath: string,
  targetName: string,
): Promise<string> {
  const uniqueName = await getUniqueTargetName(rootPath, targetName);
  const fullPath = await join(rootPath, uniqueName);
  const lastSlash = Math.max(
    fullPath.lastIndexOf("/"),
    fullPath.lastIndexOf("\\"),
  );
  if (lastSlash > 0) {
    const parentDir = fullPath.substring(0, lastSlash);
    if (!(await pathExists(parentDir))) {
      await mkdirPath(parentDir);
    }
  }
  if (isBrowserProjectPath(rootPath)) {
    let bytes: Uint8Array;
    if (isStagedBrowserFilePath(sourcePath)) {
      const file = getStagedBrowserFile(sourcePath);
      if (!file) {
        throw new Error("The selected attachment is no longer available.");
      }
      bytes = new Uint8Array(await file.arrayBuffer());
    } else if (isBrowserProjectPath(sourcePath)) {
      bytes = await readBrowserFile(sourcePath);
    } else {
      bytes = new Uint8Array(await readFile(sourcePath));
    }
    await writeBrowserFile(fullPath, bytes);
    return uniqueName;
  }
  await copyFile(sourcePath, fullPath);
  return uniqueName;
}

export async function deleteFileFromDisk(absolutePath: string): Promise<void> {
  log.debug(`Deleting file: ${absolutePath}`);
  if (isBrowserProjectPath(absolutePath)) {
    return removeBrowserPath(absolutePath, false);
  }
  await remove(absolutePath);
}

export async function deleteFolderFromDisk(
  absolutePath: string,
): Promise<void> {
  log.debug(`Deleting folder: ${absolutePath}`);
  if (isBrowserProjectPath(absolutePath)) {
    return removeBrowserPath(absolutePath, true);
  }
  await remove(absolutePath, { recursive: true });
}

export async function renameFileOnDisk(
  oldPath: string,
  newPath: string,
): Promise<void> {
  log.debug(`Renaming: ${oldPath} → ${newPath}`);
  if (isBrowserProjectPath(oldPath) || isBrowserProjectPath(newPath)) {
    const bytes = await readBrowserFile(oldPath);
    await writeBrowserFile(newPath, bytes);
    await removeBrowserPath(oldPath, false);
    return;
  }
  await rename(oldPath, newPath);
}

export async function createDirectory(absolutePath: string): Promise<void> {
  await mkdirPath(absolutePath);
}

async function mkdirPath(absolutePath: string): Promise<void> {
  if (isBrowserProjectPath(absolutePath)) {
    return mkdirBrowserPath(absolutePath);
  }
  await mkdir(absolutePath, { recursive: true });
}

async function pathExists(absolutePath: string): Promise<boolean> {
  if (isBrowserProjectPath(absolutePath)) {
    return browserPathExists(absolutePath);
  }
  return tauriExists(absolutePath);
}

export async function join(...parts: string[]): Promise<string> {
  if (parts.some(isBrowserProjectPath)) {
    return browserJoin(...parts);
  }
  return tauriJoin(...parts);
}

export async function exists(absolutePath: string): Promise<boolean> {
  return pathExists(absolutePath);
}

async function getBrowserSearchableFiles(
  rootPath: string,
  overrideFiles?: readonly BrowserSearchableFile[],
): Promise<readonly BrowserSearchableFile[]> {
  if (overrideFiles) return overrideFiles;
  const { useDocumentStore } = await import("@/stores/document-store");
  const storeFiles = useDocumentStore.getState().files;
  if (storeFiles.length > 0) {
    return storeFiles;
  }
  if (isBrowserProjectPath(rootPath)) {
    const scanned = await scanBrowserProjectFolder(rootPath);
    const loaded: BrowserSearchableFile[] = [];
    for (const f of scanned.files) {
      if (f.type === "pdf" || f.type === "image") continue;
      try {
        const content = await readBrowserTextFile(f.absolutePath);
        loaded.push({
          relativePath: f.relativePath,
          absolutePath: f.absolutePath,
          type: f.type,
          content,
        });
      } catch {
        // Skip unreadable files in browser fallback
      }
    }
    return loaded;
  }
  return [];
}

export async function searchProjectText(
  request: ProjectSearchRequest,
  browserFiles?: readonly BrowserSearchableFile[],
): Promise<ProjectSearchResponse> {
  if (!isTauri() || isBrowserProjectPath(request.projectRoot)) {
    const files = await getBrowserSearchableFiles(
      request.projectRoot,
      browserFiles,
    );
    return searchProjectTextInBrowser(request, files);
  }
  return invoke<ProjectSearchResponse>("search_project_text", { request });
}

export async function replaceProjectText(
  request: ProjectReplaceRequest,
  browserFiles?: readonly BrowserSearchableFile[],
): Promise<ProjectReplaceResponse> {
  if (!isTauri() || isBrowserProjectPath(request.projectRoot)) {
    const files = await getBrowserSearchableFiles(
      request.projectRoot,
      browserFiles,
    );
    return replaceProjectTextInBrowser(
      request,
      files,
      async (path, content) => {
        await writeTexFileContent(path, content);
      },
    );
  }
  return invoke<ProjectReplaceResponse>("replace_project_text", { request });
}

export async function getProjectOutline(
  request: ProjectOutlineRequest,
  browserFiles?: readonly BrowserSearchableFile[],
): Promise<ProjectOutlineResponse> {
  if (!isTauri() || isBrowserProjectPath(request.projectRoot)) {
    const files = await getBrowserSearchableFiles(
      request.projectRoot,
      browserFiles,
    );
    return getProjectOutlineInBrowser(request, files);
  }
  return invoke<ProjectOutlineResponse>("get_project_outline", { request });
}
