import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isBrowserProjectPath } from "@/lib/browser-project/constants";
import { ensureBrowserProjectAccessible } from "@/lib/browser-project/fsa-persistence";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  isStagedBrowserFilePath,
  stagedBrowserFileName,
} from "@/lib/browser-project/attachment-staging";
import {
  scanProjectFolder,
  readTexFileContent,
  writeTexFileContent,
  computeSha256Hex,
  WriteConflictError,
  createFileOnDisk,
  copyFileToProject,
  deleteFileFromDisk,
  deleteFolderFromDisk,
  renameFileOnDisk,
  getUniqueTargetName,
  createDirectory,
  join,
  LARGE_FILE_THRESHOLD,
  getProjectFileType,
  isCompilableSource,
  isTextContent,
  type ProjectFileType,
} from "@/lib/tauri/fs";
import { useHistoryStore } from "@/stores/history-store";
import { useFileMarksStore, projectMarks } from "@/stores/file-marks-store";
import {
  stopStreamingTab,
  useClaudeChatStore,
} from "@/stores/claude-chat-store";
import {
  hasPinnedCompileRoot,
  resolvePreviewCompileRoot,
} from "@/lib/compile-root-preference";
import { clearDocCache } from "@/lib/mupdf/pdf-doc-cache";
import { resetMupdfClient } from "@/lib/mupdf/mupdf-client";
import { clearScrollPositionCache } from "@/components/workspace/preview/pdf-viewer";
import { clearZoomCache } from "@/components/workspace/preview/pdf-preview";
import { clearAllHighlights } from "@/stores/annotation-store";
import {
  attachHighlights,
  detachHighlights,
} from "@/lib/highlight-persistence";
import { clearEditorStateCache } from "@/components/workspace/editor/latex-editor";
import { clearTypstDiagnostics } from "@/lib/typst-diagnostics";
import { clearLatexDiagnostics } from "@/lib/latex-diagnostics";
import { useProjectStore } from "@/stores/project-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { createLogger } from "@/lib/debug/logger";

const log = createLogger("document");
const PROJECT_RENAME_LOCK_RETRY_DELAYS_MS = [150, 300, 600, 1000];
const TEXT_READ_CONCURRENCY = 8;
/** Monotonic token so a stale openProject run can never clobber a newer one. */
let openSeq = 0;

export interface ProjectFsChangeEvent {
  rootPath: string;
  changed: string[];
  created: string[];
  deleted: string[];
  rescanFolders: boolean;
}

let watcherUnlisten: UnlistenFn | null = null;
let watcherSubscribedRoot: string | null = null;

/**
 * Run async work over `items` with a bounded worker pool so IPC file reads
 * execute concurrently without overwhelming the bridge.
 */
async function readTextFilesConcurrently<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
  concurrency: number = TEXT_READ_CONCURRENCY,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      if (item !== undefined) {
        await worker(item);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => run()),
  );
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeRelativePath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function parentFoldersOf(relPath: string): string[] {
  const parts = relPath.split("/");
  const parents: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    parents.push(parts.slice(0, i).join("/"));
  }
  return parents;
}

async function stopProjectWatcher(forceInvoke = false): Promise<void> {
  const hadListener =
    watcherUnlisten !== null || watcherSubscribedRoot !== null;
  const unlisten = watcherUnlisten;
  watcherUnlisten = null;
  watcherSubscribedRoot = null;
  if (unlisten) {
    try {
      unlisten();
    } catch {
      /* ignore unlisten cleanup errors */
    }
  }
  if (isTauri() && (hadListener || forceInvoke)) {
    try {
      await invoke("stop_project_watcher");
    } catch (err) {
      log.warn("Failed to stop project watcher", { error: String(err) });
    }
  }
}

async function startProjectWatcher(
  rootPath: string,
  expectedRun: number,
  onEvent: (event: ProjectFsChangeEvent) => Promise<void>,
): Promise<boolean> {
  await stopProjectWatcher();
  if (expectedRun !== openSeq) return false;
  if (!isTauri() || isBrowserProjectPath(rootPath)) {
    return false;
  }

  let unlisten: UnlistenFn | null = null;
  try {
    unlisten = await listen<ProjectFsChangeEvent>(
      "project-fs-changed",
      (event) => {
        void onEvent(event.payload);
      },
    );
    if (expectedRun !== openSeq) {
      unlisten();
      return false;
    }
    await invoke("start_project_watcher", { rootPath });
    if (expectedRun !== openSeq) {
      unlisten();
      await invoke("stop_project_watcher").catch(() => {});
      return false;
    }
    watcherUnlisten = unlisten;
    watcherSubscribedRoot = normalizeProjectRoot(rootPath);
    return true;
  } catch (err) {
    if (unlisten) {
      try {
        unlisten();
      } catch {
        /* ignore cleanup errors */
      }
    }
    log.warn(
      "Native filesystem watcher unavailable; falling back to periodic refresh",
      { rootPath, error: String(err) },
    );
    return false;
  }
}
export interface FileConflict {
  diskContent: string;
  diskMtimeMs?: number;
  diskSha256?: string;
  detectedAt: number;
}

export interface ProjectFile {
  id: string; // relativePath is the id
  name: string;
  relativePath: string;
  absolutePath: string;
  type: ProjectFileType;
  content?: string;
  dataUrl?: string;
  isDirty: boolean;
  /** File size in bytes (from stat). Used to skip auto-loading large files. */
  fileSize?: number;
  /** Last known disk modification time in ms since Unix epoch. */
  diskMtimeMs?: number;
  /** Last known disk content SHA-256 hex digest. */
  diskSha256?: string;
  /** Set when external disk edits diverge from this dirty buffer. */
  conflict?: FileConflict | null;
}

// ── PDF bytes cache (kept outside Zustand to avoid React diffing large buffers) ──
// Keyed by rootFileId. Consumers read via getPdfBytes() / getCurrentPdfBytes().
const _pdfBytesCache = new Map<string, Uint8Array>();
/** Current active PDF root file id (mirrors what Zustand tracks via pdfRevision). */
let _currentPdfRootId: string | null = null;
let _isSyncingTabs = false;

/** Get PDF bytes for a specific root file id. */
export function getPdfBytes(rootFileId: string): Uint8Array | undefined {
  return _pdfBytesCache.get(rootFileId);
}

/** Get the current active PDF bytes (convenience for components that don't know the rootId). */
export function getCurrentPdfBytes(): Uint8Array | null {
  return _currentPdfRootId
    ? (_pdfBytesCache.get(_currentPdfRootId) ?? null)
    : null;
}

/** Get the root file id for the currently displayed PDF, if any. */
export function getCurrentPdfRootId(): string | null {
  return _currentPdfRootId;
}

export function clearPdfBytesCache() {
  _pdfBytesCache.clear();
  _currentPdfRootId = null;
}

export interface DocumentState {
  projectRoot: string | null;
  files: ProjectFile[];
  folders: string[];
  activeFileId: string;
  cursorPosition: number;
  selectionRange: { start: number; end: number } | null;
  jumpToPosition: number | null;
  /** Request to reveal (select + expand to) a path in the sidebar file tree. */
  revealRequest: {
    path: string;
    type: "file" | "folder";
    nonce: number;
  } | null;
  isThreadOpen: boolean;
  /** Bumped whenever PDF bytes change — triggers re-render without storing bytes in state. */
  pdfRevision: number;
  compileError: string | null;
  isCompiling: boolean;
  /** When true, a recompile will be triggered after the current compile finishes. */
  pendingRecompile: boolean;
  isSaving: boolean;
  initialized: boolean;
  /** True when the native Rust filesystem watcher is actively monitoring `projectRoot`. */
  isWatcherActive: boolean;
  /** Incremented on every file content change; used to skip no-op recompiles. */
  contentGeneration: number;
  /** File id of the most recently edited document (for scoped auto-compile). */
  lastEditedFileId: string | null;
  /** Per-root-file cache: rootFileId → compile error message. */
  compileErrorCache: Map<string, string>;
  /** Per-root-file: rootFileId → contentGeneration at last successful compile. */
  lastCompiledGenerations: Map<string, number>;
  /** Per-root-file: rootFileId → page count from last successful PDF load. */
  compiledPageCounts: Map<string, number>;
  /** True when the Conflict Resolution Modal is open. */
  conflictModalOpen: boolean;
  /** Pending close action awaiting user confirmation when unsaved/conflicted buffers exist. */
  pendingCloseAction: "window" | "project" | null;
  /** Pulse highlight in the PDF preview after forward SyncTeX. */
  forwardSyncPulse: {
    rootFileId: string;
    page: number;
    x: number;
    y: number;
    width: number;
    height: number;
    nonce: number;
  } | null;

  openProject: (rootPath: string) => Promise<void>;
  renameProject: (newName: string) => Promise<void>;
  closeProject: () => Promise<void>;
  forceCloseProject: () => Promise<void>;
  setConflictModalOpen: (open: boolean) => void;
  setPendingCloseAction: (action: "window" | "project" | null) => void;
  resolveConflictOverwrite: (id: string) => Promise<void>;
  resolveConflictAcceptDisk: (id: string) => Promise<void>;
  resolveConflictSaveCopy: (id: string) => Promise<string | null>;
  setActiveFile: (id: string) => void;
  /** Switch the PDF preview to a compile root without changing the active editor file. */
  setPreviewRoot: (rootId: string) => void;
  addFile: (file: Omit<ProjectFile, "id" | "isDirty">) => string;
  deleteFile: (id: string) => Promise<void>;
  deleteFolder: (folderPath: string) => Promise<void>;
  renameFile: (id: string, name: string) => void;
  updateFileContent: (id: string, content: string) => void;
  updateImageDataUrl: (id: string, dataUrl: string) => void;
  setCursorPosition: (position: number) => void;
  setSelectionRange: (range: { start: number; end: number } | null) => void;
  requestJumpToPosition: (position: number) => void;
  clearJumpRequest: () => void;
  requestRevealInTree: (path: string, type: "file" | "folder") => void;
  clearRevealRequest: () => void;
  setThreadOpen: (open: boolean) => void;
  /**
   * Store compiled PDF bytes for a root.
   *
   * `compiledGeneration` is the `contentGeneration` the bytes were built from,
   * captured before the source was written. Pass `null` when the build cannot
   * be attributed to one generation (a partial save, or the document moved
   * while writing): no stamp is recorded, so the next build is not skipped.
   * Omitting it is the same as `null` — only a caller that knows what it built
   * may claim a generation.
   */
  setPdfData: (
    data: Uint8Array | null,
    rootFileId?: string,
    compiledGeneration?: number | null,
  ) => void;
  setCompiledPageCount: (rootFileId: string, pageCount: number) => void;
  setForwardSyncPulse: (pulse: DocumentState["forwardSyncPulse"]) => void;
  setCompileError: (error: string | null, rootFileId?: string) => void;
  setIsCompiling: (isCompiling: boolean) => void;
  setPendingRecompile: (pending: boolean) => void;
  setIsSaving: (isSaving: boolean) => void;
  insertAtCursor: (text: string) => void;
  replaceSelection: (start: number, end: number, text: string) => void;
  findAndReplace: (find: string, replace: string) => boolean;
  setInitialized: () => void;
  saveFile: (id: string) => Promise<void>;
  saveAllFiles: () => Promise<void>;
  saveCurrentFile: () => Promise<void>;
  createNewFile: (
    name: string,
    type: "tex" | "image",
    folder?: string,
  ) => Promise<void>;
  createFolder: (name: string, parentFolder?: string) => Promise<void>;
  importFiles: (
    sourcePaths: string[],
    targetFolder?: string,
  ) => Promise<string[]>;
  moveFile: (fileId: string, targetFolder: string | null) => Promise<void>;
  moveFolder: (
    folderPath: string,
    targetFolder: string | null,
  ) => Promise<void>;
  reloadFile: (relativePath: string) => Promise<void>;
  /** Synchronize contents written by multi-file replace back into open buffers. */
  applyReplacedFiles: (updatedContents: Record<string, string>) => void;
  applyFsChanges: (event: ProjectFsChangeEvent) => Promise<void>;
  refreshFiles: () => Promise<void>;
  /** Load content for a file that was skipped during project open (large file). */
  loadFileContent: (id: string) => Promise<void>;

  get fileName(): string;
  get content(): string;
  setFileName: (name: string) => void;
  setContent: (content: string) => void;
}

function getActiveFile(state: { files: ProjectFile[]; activeFileId: string }) {
  return state.files.find((f) => f.id === state.activeFileId);
}

/**
 * Resolve the root .tex file for compilation.
 *
 * Priority order:
 * 1. `% !TEX root = <file>` magic comment in the first 20 lines of the active file
 * 2. The file itself, if it contains `\documentclass`
 * 3. `main.tex` or `document.tex` that contains `\documentclass`
 * 4. Any other .tex file in the project that contains `\documentclass`
 * 5. Fallback: the active file itself
 */
export function resolveTexRoot(fileId: string, files: ProjectFile[]): string {
  const file = files.find((f) => f.id === fileId);
  if (!file || file.type !== "tex" || !file.content) return fileId;

  // 1. Check for % !TEX root magic comment
  const lines = file.content.split("\n").slice(0, 20);
  for (const line of lines) {
    const match = line.match(/^%\s*!TEX\s+root\s*=\s*(.+)/i);
    if (match) {
      const rootPath = match[1].trim();
      const target =
        files.find((f) => f.relativePath === rootPath) ??
        files.find((f) => f.name === rootPath);
      if (target) return target.id;
    }
  }

  // 2. If the current file contains \documentclass, it is a root file
  if (/\\documentclass[\s{[]/.test(file.content)) {
    return fileId;
  }

  // 3. Look for main.tex or document.tex with \documentclass
  const wellKnown = files.find(
    (f) =>
      (f.name === "main.tex" || f.name === "document.tex") &&
      f.type === "tex" &&
      f.content &&
      /\\documentclass[\s{[]/.test(f.content),
  );
  if (wellKnown) return wellKnown.id;

  // 4. Any .tex file with \documentclass
  const anyRoot = files.find(
    (f) =>
      f.type === "tex" &&
      f.id !== fileId &&
      f.content &&
      /\\documentclass[\s{[]/.test(f.content),
  );
  if (anyRoot) return anyRoot.id;

  // 5. Fallback: the active file itself
  return fileId;
}

/** Re-key the external PDF bytes cache when a file is renamed/moved. */
function migratePdfBytesKey(oldKey: string, newKey: string) {
  if (!_pdfBytesCache.has(oldKey)) return;
  const bytes = _pdfBytesCache.get(oldKey)!;
  _pdfBytesCache.delete(oldKey);
  _pdfBytesCache.set(newKey, bytes);
  if (_currentPdfRootId === oldKey) _currentPdfRootId = newKey;
}

/** Re-key a Map entry when a file is renamed/moved. */
function migrateCacheKey<V>(
  map: Map<string, V>,
  oldKey: string,
  newKey: string,
): Map<string, V> {
  if (!map.has(oldKey)) return map;
  const copy = new Map(map);
  const val = copy.get(oldKey)!;
  copy.delete(oldKey);
  copy.set(newKey, val);
  return copy;
}

function normalizeProjectRoot(rootPath: string): string {
  return rootPath.replace(/[\\/]+$/, "");
}

function splitProjectRoot(rootPath: string): {
  parentPath: string;
  folderName: string;
  separator: string;
} {
  const normalized = normalizeProjectRoot(rootPath);
  const lastSep = Math.max(
    normalized.lastIndexOf("/"),
    normalized.lastIndexOf("\\"),
  );
  if (lastSep < 0) {
    throw new Error("Project path has no parent folder");
  }

  const separator = normalized[lastSep];
  return {
    parentPath: lastSep === 0 ? separator : normalized.slice(0, lastSep),
    folderName: normalized.slice(lastSep + 1),
    separator,
  };
}

function buildRenamedProjectRoot(rootPath: string, newName: string): string {
  const name = newName.trim();
  if (!name) throw new Error("Project name cannot be empty");
  if (name === "." || name === "..") {
    throw new Error("Project name cannot be . or ..");
  }
  if (/[\\/<>:"|?*]/.test(name) || /[\s.]$/.test(name)) {
    throw new Error("Project name contains characters Windows cannot use");
  }

  const { parentPath, folderName, separator } = splitProjectRoot(rootPath);
  if (name === folderName) return normalizeProjectRoot(rootPath);
  return `${parentPath}${parentPath.endsWith(separator) ? "" : separator}${name}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWindowsFolderLockError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("os error 32") ||
    message.includes("being used by another process") ||
    message.includes("another program is using") ||
    message.includes("进程无法访问") ||
    message.includes("另一个程序正在使用")
  );
}

function formatProjectRenameError(error: unknown): string {
  if (isWindowsFolderLockError(error)) {
    return [
      "Project folder is still in use.",
      "Close any external PDF viewer, terminal, Python process, or file explorer preview using this project, then try again.",
    ].join(" ");
  }
  return error instanceof Error ? error.message : String(error);
}

async function renameProjectRootWithRetry(
  oldRoot: string,
  newRoot: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFileOnDisk(oldRoot, newRoot);
      return;
    } catch (error) {
      const delay = PROJECT_RENAME_LOCK_RETRY_DELAYS_MS[attempt];
      if (!isWindowsFolderLockError(error) || delay == null) {
        throw new Error(formatProjectRenameError(error));
      }
      await sleep(delay);
    }
  }
}

async function waitForCompileToFinish(
  getState: () => DocumentState,
): Promise<void> {
  const started = Date.now();
  while (getState().isCompiling) {
    if (Date.now() - started > 10_000) {
      throw new Error(
        "Compilation is still running. Wait for it to finish before renaming the project.",
      );
    }
    await sleep(200);
  }
}

// Auto-save: debounced save 2 seconds after last content change
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
// Store reference set after creation to avoid TDZ issues
let storeRef: typeof useDocumentStore | null = null;

/**
 * Hook the editor registers so store actions that mutate file content
 * (insertAtCursor, replaceSelection, findAndReplace) can first pull any
 * debounced keystrokes out of the editor before reading `file.content`.
 * Without this, externally-triggered edits would compute against a stale
 * base while typing (the editor pushes snapshots on a short debounce).
 */
let editorContentFlushHook: (() => void) | null = null;

export function registerEditorContentFlush(flush: (() => void) | null): void {
  editorContentFlushHook = flush;
}

export function flushPendingEditorEdits(): void {
  editorContentFlushHook?.();
}

function scheduleAutoSave() {
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(async () => {
    const store = storeRef;
    if (!store) return;
    const state = store.getState();
    const dirtyFiles = state.files.filter(
      (f) => f.isDirty && f.content != null && !f.conflict,
    );
    if (dirtyFiles.length > 0) {
      await state.saveAllFiles();
    }
  }, 2000);
}

export const useDocumentStore = create<DocumentState>()((set, get) => ({
  projectRoot: null,
  files: [],
  folders: [],
  activeFileId: "",
  cursorPosition: 0,
  selectionRange: null,
  jumpToPosition: null,
  revealRequest: null,
  isThreadOpen: false,
  pdfRevision: 0,
  compileError: null,
  isCompiling: false,
  pendingRecompile: false,
  isSaving: false,
  initialized: false,
  isWatcherActive: false,
  contentGeneration: 0,
  lastEditedFileId: null,
  compileErrorCache: new Map(),
  lastCompiledGenerations: new Map(),
  compiledPageCounts: new Map(),
  conflictModalOpen: false,
  pendingCloseAction: null,
  forwardSyncPulse: null,

  openProject: async (rootPath: string) => {
    const myRun = ++openSeq;
    log.info(`Opening project: ${rootPath}`);
    if (get().isWatcherActive || watcherUnlisten !== null) {
      await stopProjectWatcher();
      if (myRun !== openSeq) return;
      set({ isWatcherActive: false });
    }
    if (isBrowserProjectPath(rootPath) || !isTauri()) {
      await ensureBrowserProjectAccessible(rootPath);
    } else {
      await invoke("allow_project_directory", { rootPath });
    }
    const { files: fsFiles, folders: fsFolders } =
      await scanProjectFolder(rootPath);

    const projectFiles: ProjectFile[] = fsFiles.map((f) => ({
      id: f.relativePath,
      name: f.relativePath.split(/[/\\]/).pop() || f.relativePath,
      relativePath: f.relativePath,
      absolutePath: f.absolutePath,
      type: f.type,
      isDirty: false,
      fileSize: f.fileSize,
      diskMtimeMs: f.mtimeMs,
      conflict: null,
    }));

    // Load text content with a bounded worker pool instead of one IPC per
    // file in sequence — project open was previously O(files) round trips.
    const loadableTextFiles = projectFiles.filter((pf) => {
      if (!isTextContent(pf.type)) return false;
      const isLargeNonEssential =
        pf.type === "other" && (pf.fileSize ?? 0) > LARGE_FILE_THRESHOLD;
      return !isLargeNonEssential;
    });
    await readTextFilesConcurrently(loadableTextFiles, async (pf) => {
      try {
        const content = await readTexFileContent(pf.absolutePath);
        pf.content = content;
        pf.diskSha256 = computeSha256Hex(content);
      } catch {
        pf.content = "";
        pf.diskSha256 = computeSha256Hex("");
      }
    });

    // A newer openProject superseded this run — bail before touching any state.
    if (myRun !== openSeq) return;

    // Images render through getAssetUrl (convertFileSrc); their bytes are
    // not embedded into the store at open time. The crop flow reads the
    // dataUrl on demand when the user enters crop mode.

    // Find the main tex file
    const mainTex =
      projectFiles.find(
        (f) =>
          f.name === "main.tex" ||
          f.name === "document.tex" ||
          f.name === "main.typ" ||
          f.name === "resume.typ",
      ) ||
      projectFiles.find((f) => f.type === "tex") ||
      projectFiles.find((f) => f.type === "typst");

    // Pinned .tex files open by default: pick the first one (by manual pin
    // order) as the active file, falling back to main.tex when nothing is pinned.
    const marks = projectMarks(useFileMarksStore.getState().marks, rootPath);
    const firstPinnedTex = projectFiles
      .filter(
        (f) => isCompilableSource(f.type) && marks.get(f.relativePath)?.pinned,
      )
      .sort((a, b) => {
        const aOrder = marks.get(a.relativePath)?.pinOrder ?? 0;
        const bOrder = marks.get(b.relativePath)?.pinOrder ?? 0;
        if (aOrder !== bOrder) return aOrder - bOrder;
        return a.name.localeCompare(b.name);
      })[0];

    clearPdfBytesCache();
    clearScrollPositionCache();
    clearZoomCache();
    clearTypstDiagnostics();
    clearLatexDiagnostics();
    set({
      projectRoot: rootPath,
      files: projectFiles,
      folders: fsFolders,
      activeFileId:
        firstPinnedTex?.id || mainTex?.id || projectFiles[0]?.id || "",
      pdfRevision: 0,
      compileError: null,
      compileErrorCache: new Map(),
      lastCompiledGenerations: new Map(),
      compiledPageCounts: new Map(),
      conflictModalOpen: false,
      pendingCloseAction: null,
      forwardSyncPulse: null,
      initialized: true,
      cursorPosition: 0,
      selectionRange: null,
      lastEditedFileId: null,
    });

    const opened = get();
    if (hasPinnedCompileRoot(rootPath, projectFiles)) {
      get().setPreviewRoot(
        resolvePreviewCompileRoot(rootPath, opened.activeFileId, projectFiles),
      );
    }

    // Initialize history system early so snapshots work before the panel is opened
    const historyStore = useHistoryStore.getState();
    historyStore
      .init(rootPath)
      .then(() => historyStore.loadSnapshots(rootPath))
      .catch((err) => {
        log.error("Failed to initialize history", { error: String(err) });
      });

    // Load saved PDF highlights and begin persisting changes for this project.
    attachHighlights(rootPath).catch((err) => {
      log.error("Failed to attach highlights", { error: String(err) });
    });

    // Start the native Rust filesystem watcher for desktop projects.
    // Falls back gracefully to diff-gated periodic refresh on browser projects
    // or if OS watch limits (e.g. Linux inotify) prevent watching.
    const watcherStarted = await startProjectWatcher(
      rootPath,
      myRun,
      async (event) => {
        await get().applyFsChanges(event);
      },
    );
    if (myRun === openSeq) {
      set({ isWatcherActive: watcherStarted });
    }
  },

  renameProject: async (newName: string) => {
    const state = get();
    if (!state.projectRoot) throw new Error("No project open");

    const oldRoot = state.projectRoot;
    const newRoot = buildRenamedProjectRoot(oldRoot, newName);
    if (newRoot === normalizeProjectRoot(oldRoot)) return;

    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    await waitForCompileToFinish(get);

    const chatState = useClaudeChatStore.getState();
    const streamingTabs =
      "tabs" in chatState && Array.isArray(chatState.tabs)
        ? chatState.tabs.filter((tab) => tab.isStreaming)
        : [];
    if (streamingTabs.length > 0) {
      await Promise.all(
        streamingTabs.map((tab) => stopStreamingTab(tab.id).catch(() => {})),
      );
      await sleep(250);
    }

    await state.saveAllFiles();
    const dirtyFiles = get().files.filter(
      (f) => f.isDirty && f.content != null,
    );
    if (dirtyFiles.length > 0) {
      throw new Error("Save failed. Please save changes before renaming.");
    }

    clearPdfBytesCache();
    clearScrollPositionCache();
    clearZoomCache();
    clearEditorStateCache();
    clearTypstDiagnostics();
    clearLatexDiagnostics();
    useHistoryStore.getState().reset();
    set((s) => ({
      pdfRevision: s.pdfRevision + 1,
      compileError: null,
      compileErrorCache: new Map(),
      lastCompiledGenerations: new Map(),
      compiledPageCounts: new Map(),
      forwardSyncPulse: null,
    }));
    await clearDocCache();
    resetMupdfClient();
    // Release OS directory watcher handle before renaming so Windows folder
    // lock retries do not fail.
    if (!isBrowserProjectPath(oldRoot) && isTauri()) {
      await stopProjectWatcher(true);
      set({ isWatcherActive: false });
    }
    await sleep(150);

    try {
      await renameProjectRootWithRetry(oldRoot, newRoot);
    } catch (renameErr) {
      // Restore watcher for the original root if rename failed.
      if (!isBrowserProjectPath(oldRoot) && isTauri()) {
        const restarted = await startProjectWatcher(
          oldRoot,
          openSeq,
          async (event) => {
            await get().applyFsChanges(event);
          },
        );
        set({ isWatcherActive: restarted });
      }
      throw renameErr;
    }
    try {
      await invoke("migrate_project_sessions", {
        oldProjectPath: oldRoot,
        newProjectPath: newRoot,
      });
    } catch (err) {
      log.warn("Failed to migrate project sessions after rename", {
        oldRoot,
        newRoot,
        error: String(err),
      });
    }
    const projectStore = useProjectStore.getState();
    projectStore.renameRecentProject(oldRoot, newRoot);
    projectStore.setLastProjectFolder(splitProjectRoot(newRoot).parentPath);

    await get().openProject(newRoot);
  },

  closeProject: async () => {
    flushPendingEditorEdits();
    // Dirty buffers and unresolved disk conflicts need an explicit decision
    // (save, discard, or resolve) from UnsavedChangesDialog; closing silently
    // would either lose edits or overwrite an external change.
    const hasUnsavedOrConflicts = get().files.some(
      (f) => f.isDirty || Boolean(f.conflict),
    );
    if (hasUnsavedOrConflicts) {
      set({ pendingCloseAction: "project" });
      return;
    }
    await get().forceCloseProject();
  },

  forceCloseProject: async () => {
    // Discards unsaved buffers by design: callers reach this only after the
    // user chose "close without saving" (UnsavedChangesDialog), after a save,
    // or when the project itself is being deleted.
    log.info("Closing project");
    openSeq += 1;
    flushPendingEditorEdits();
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    const hadDesktopProject =
      Boolean(get().projectRoot) &&
      !isBrowserProjectPath(get().projectRoot ?? "") &&
      isTauri();
    void stopProjectWatcher(hadDesktopProject);
    void clearDocCache().then(() => resetMupdfClient());
    clearScrollPositionCache();
    clearZoomCache();
    clearEditorStateCache();
    clearPdfBytesCache();
    clearTypstDiagnostics();
    clearLatexDiagnostics();
    // Flush pending highlight saves and stop persisting before clearing memory,
    // so the reset below never overwrites the project's highlights.json.
    detachHighlights();
    clearAllHighlights();
    set({
      projectRoot: null,
      files: [],
      folders: [],
      activeFileId: "",
      pdfRevision: 0,
      compileError: null,
      compileErrorCache: new Map(),
      lastCompiledGenerations: new Map(),
      compiledPageCounts: new Map(),
      conflictModalOpen: false,
      pendingCloseAction: null,
      forwardSyncPulse: null,
      initialized: false,
      isWatcherActive: false,
    });
    useEditorTabsStore.getState().resetTabs();
    // Reset chat session so stale messages don't leak into the next project
    useClaudeChatStore.getState().newSession();
  },

  setConflictModalOpen: (open) => set({ conflictModalOpen: open }),

  setPendingCloseAction: (action) => set({ pendingCloseAction: action }),

  resolveConflictOverwrite: async (id) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (!file || file.content == null) return;

    const snapshot = file.content;
    const result = await writeTexFileContent(file.absolutePath, snapshot, {
      force: true,
    });
    const nextSha256 = result?.sha256 ?? computeSha256Hex(snapshot);
    set((s) => {
      const nextFiles = s.files.map((f) =>
        f.id === id
          ? {
              ...f,
              isDirty: f.content === snapshot ? false : f.isDirty,
              diskMtimeMs: result?.mtimeMs ?? f.diskMtimeMs,
              diskSha256: nextSha256,
              conflict: null,
            }
          : f,
      );
      const hasRemaining = nextFiles.some((f) => Boolean(f.conflict));
      return {
        files: nextFiles,
        conflictModalOpen: hasRemaining ? s.conflictModalOpen : false,
      };
    });
    const updated = get().files.find((f) => f.id === id);
    if (updated && !updated.isDirty) {
      useEditorTabsStore.getState().setDirty(id, false);
    }
  },

  resolveConflictAcceptDisk: async (id) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (!file || !file.conflict) return;

    const { diskContent, diskMtimeMs, diskSha256 } = file.conflict;
    const resolvedSha = diskSha256 ?? computeSha256Hex(diskContent);
    set((s) => {
      const nextFiles = s.files.map((f) =>
        f.id === id
          ? {
              ...f,
              content: diskContent,
              isDirty: false,
              diskMtimeMs: diskMtimeMs ?? f.diskMtimeMs,
              diskSha256: resolvedSha,
              conflict: null,
            }
          : f,
      );
      const hasRemaining = nextFiles.some((f) => Boolean(f.conflict));
      return {
        files: nextFiles,
        contentGeneration: s.contentGeneration + 1,
        conflictModalOpen: hasRemaining ? s.conflictModalOpen : false,
      };
    });
    useEditorTabsStore.getState().setDirty(id, false);
  },

  resolveConflictSaveCopy: async (id) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (!file || !file.conflict || !state.projectRoot) return null;

    const unsavedContent = file.content ?? "";
    const { diskContent, diskMtimeMs, diskSha256 } = file.conflict;
    const dotIdx = file.relativePath.lastIndexOf(".");
    const slashIdx = file.relativePath.lastIndexOf("/");
    const hasExt = dotIdx > slashIdx + 1;
    const base = hasExt
      ? file.relativePath.slice(0, dotIdx)
      : file.relativePath;
    const ext = hasExt ? file.relativePath.slice(dotIdx) : "";
    const copyCandidate = `${base}.conflict-copy${ext}`;
    const uniqueRelativePath = await getUniqueTargetName(
      state.projectRoot,
      copyCandidate,
    );
    const copyAbsPath = await createFileOnDisk(
      state.projectRoot,
      uniqueRelativePath,
      unsavedContent,
    );
    const copySha256 = computeSha256Hex(unsavedContent);
    const resolvedDiskSha = diskSha256 ?? computeSha256Hex(diskContent);
    const copyName =
      uniqueRelativePath.split(/[/\\]/).pop() || uniqueRelativePath;

    set((s) => {
      const updatedFiles = s.files.map((f) =>
        f.id === id
          ? {
              ...f,
              content: diskContent,
              isDirty: false,
              diskMtimeMs: diskMtimeMs ?? f.diskMtimeMs,
              diskSha256: resolvedDiskSha,
              conflict: null,
            }
          : f,
      );
      const copyFile: ProjectFile = {
        id: uniqueRelativePath,
        name: copyName,
        relativePath: uniqueRelativePath,
        absolutePath: copyAbsPath,
        type: file.type,
        content: unsavedContent,
        isDirty: false,
        diskMtimeMs: Date.now(),
        diskSha256: copySha256,
        conflict: null,
      };
      const nextFiles = updatedFiles.some((f) => f.id === uniqueRelativePath)
        ? updatedFiles
        : [...updatedFiles, copyFile];
      const hasRemaining = nextFiles.some((f) => Boolean(f.conflict));
      return {
        files: nextFiles,
        contentGeneration: s.contentGeneration + 1,
        conflictModalOpen: hasRemaining ? s.conflictModalOpen : false,
      };
    });
    useEditorTabsStore.getState().setDirty(id, false);
    return uniqueRelativePath;
  },

  setActiveFile: (id) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (file && !_isSyncingTabs) {
      const tabsStore = useEditorTabsStore.getState();
      const isAlreadyActive =
        tabsStore.activeTabId === file.id ||
        tabsStore.activeTabId === file.relativePath;
      if (!isAlreadyActive) {
        _isSyncingTabs = true;
        try {
          tabsStore.openTab({
            id: file.id,
            path: file.relativePath,
            title: file.name,
          });
        } finally {
          _isSyncingTabs = false;
        }
      }
    }
    if (!file || file.type !== "tex") {
      set({
        activeFileId: id,
        selectionRange: null,
      });
      return;
    }

    // When a compile/preview target is pinned, keep showing that PDF while the
    // user edits other .tex files (e.g. \\input chapters).
    if (hasPinnedCompileRoot(state.projectRoot, state.files)) {
      set({
        activeFileId: id,
        selectionRange: null,
      });
      return;
    }

    const rootId = resolveTexRoot(id, state.files);
    const newPdfRootId = _pdfBytesCache.has(rootId) ? rootId : null;
    const pdfRootChanged = newPdfRootId !== _currentPdfRootId;
    _currentPdfRootId = newPdfRootId;
    const cachedError = state.compileErrorCache.get(rootId) ?? null;
    set((s) => ({
      activeFileId: id,
      selectionRange: null,
      ...(pdfRootChanged ? { pdfRevision: s.pdfRevision + 1 } : {}),
      compileError: cachedError,
    }));
  },

  setPreviewRoot: (rootId) => {
    const state = get();
    const newPdfRootId = _pdfBytesCache.has(rootId) ? rootId : null;
    const pdfRootChanged = newPdfRootId !== _currentPdfRootId;
    _currentPdfRootId = newPdfRootId;
    const cachedError = state.compileErrorCache.get(rootId) ?? null;
    set((s) => ({
      ...(pdfRootChanged ? { pdfRevision: s.pdfRevision + 1 } : {}),
      compileError: cachedError,
    }));
  },

  setSelectionRange: (range) => set({ selectionRange: range }),

  requestJumpToPosition: (position) => set({ jumpToPosition: position }),

  requestRevealInTree: (path, type) =>
    set((s) => ({
      revealRequest: { path, type, nonce: (s.revealRequest?.nonce ?? 0) + 1 },
    })),
  clearRevealRequest: () => set({ revealRequest: null }),

  clearJumpRequest: () => set({ jumpToPosition: null }),

  addFile: (file) => {
    const id = file.relativePath;
    set((state) => ({
      files: [...state.files, { ...file, id, isDirty: false }],
      activeFileId: id,
    }));
    return id;
  },

  deleteFile: async (id) => {
    const state = get();
    if (state.files.length <= 1) return;
    const file = state.files.find((f) => f.id === id);
    if (file) {
      try {
        await deleteFileFromDisk(file.absolutePath);
      } catch (e) {
        log.error("Failed to delete file from disk", { error: String(e) });
        throw new Error(
          `Could not delete "${file.name}". ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    const newFiles = state.files.filter((f) => f.id !== id);
    const newActiveId =
      state.activeFileId === id ? newFiles[0].id : state.activeFileId;
    const compileErrorCache = new Map(state.compileErrorCache);
    const lastCompiledGenerations = new Map(state.lastCompiledGenerations);
    const compiledPageCounts = new Map(state.compiledPageCounts);
    _pdfBytesCache.delete(id);
    compileErrorCache.delete(id);
    lastCompiledGenerations.delete(id);
    compiledPageCounts.delete(id);
    // If the deleted file was active, show the new active file's cached PDF
    const switchingActive = state.activeFileId === id;
    const previewRootId = hasPinnedCompileRoot(state.projectRoot, newFiles)
      ? resolvePreviewCompileRoot(state.projectRoot, newActiveId, newFiles)
      : switchingActive
        ? resolveTexRoot(newActiveId, newFiles)
        : undefined;
    if (switchingActive && previewRootId) {
      _currentPdfRootId = _pdfBytesCache.has(previewRootId)
        ? previewRootId
        : null;
    }
    set((s) => ({
      files: newFiles,
      activeFileId: newActiveId,
      compileErrorCache,
      lastCompiledGenerations,
      compiledPageCounts,
      ...(switchingActive ? { pdfRevision: s.pdfRevision + 1 } : {}),
      ...(switchingActive && previewRootId
        ? {
            compileError: compileErrorCache.get(previewRootId) ?? null,
          }
        : {}),
    }));
    useEditorTabsStore.getState().removeTabOnDelete(id);
  },

  deleteFolder: async (folderPath) => {
    const state = get();
    if (!state.projectRoot) return;
    const prefix = `${folderPath}/`;
    const filesToRemove = state.files.filter((f) =>
      f.relativePath.startsWith(prefix),
    );
    const remainingFiles = state.files.filter(
      (f) => !f.relativePath.startsWith(prefix),
    );
    // Must keep at least one file
    if (remainingFiles.length === 0) return;

    // Delete folder from disk (recursive)
    try {
      const absPath = await join(state.projectRoot, folderPath);
      await deleteFolderFromDisk(absPath);
    } catch (e) {
      log.error("Failed to delete folder from disk", { error: String(e) });
      throw new Error(
        `Could not delete folder "${folderPath}". ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    // Clean caches
    const compileErrorCache = new Map(state.compileErrorCache);
    const lastCompiledGenerations = new Map(state.lastCompiledGenerations);
    const compiledPageCounts = new Map(state.compiledPageCounts);
    for (const f of filesToRemove) {
      _pdfBytesCache.delete(f.id);
      compileErrorCache.delete(f.id);
      lastCompiledGenerations.delete(f.id);
      compiledPageCounts.delete(f.id);
    }

    const removedIds = new Set(filesToRemove.map((f) => f.id));
    const newActiveId = removedIds.has(state.activeFileId)
      ? remainingFiles[0].id
      : state.activeFileId;
    const switchingActive = newActiveId !== state.activeFileId;
    const newRootId = switchingActive
      ? resolveTexRoot(newActiveId, remainingFiles)
      : undefined;
    if (switchingActive && newRootId) {
      _currentPdfRootId = _pdfBytesCache.has(newRootId) ? newRootId : null;
    }

    // Remove folder from folders list
    const newFolders = state.folders.filter(
      (f) => f !== folderPath && !f.startsWith(prefix),
    ); // include exact match since folders list contains folder paths directly

    set((s) => ({
      files: remainingFiles,
      folders: newFolders,
      activeFileId: newActiveId,
      compileErrorCache,
      lastCompiledGenerations,
      compiledPageCounts,
      ...(switchingActive ? { pdfRevision: s.pdfRevision + 1 } : {}),
      ...(switchingActive && newRootId
        ? {
            compileError: compileErrorCache.get(newRootId) ?? null,
          }
        : {}),
    }));
  },

  renameFile: async (id, name) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (!file || !state.projectRoot) return;

    const dir = file.relativePath.includes("/")
      ? file.relativePath.substring(0, file.relativePath.lastIndexOf("/"))
      : "";
    const newRelativePath = dir ? `${dir}/${name}` : name;

    const newAbsPath = await join(state.projectRoot, newRelativePath);
    try {
      await renameFileOnDisk(file.absolutePath, newAbsPath);
    } catch (e) {
      log.error("Failed to rename file on disk", { error: String(e) });
      return;
    }
    migratePdfBytesKey(id, newRelativePath);
    set((s) => {
      const compileErrorCache = migrateCacheKey(
        s.compileErrorCache,
        id,
        newRelativePath,
      );
      const lastCompiledGenerations = migrateCacheKey(
        s.lastCompiledGenerations,
        id,
        newRelativePath,
      );
      const compiledPageCounts = migrateCacheKey(
        s.compiledPageCounts,
        id,
        newRelativePath,
      );
      const isActive = s.activeFileId === id;
      return {
        files: s.files.map((f) =>
          f.id === id
            ? {
                ...f,
                name,
                relativePath: newRelativePath,
                absolutePath: newAbsPath,
                id: newRelativePath,
              }
            : f,
        ),
        activeFileId: isActive ? newRelativePath : s.activeFileId,
        compileErrorCache,
        lastCompiledGenerations,
        compiledPageCounts,
      };
    });
    useEditorTabsStore.getState().renameTab(id, newRelativePath, name);
  },

  updateFileContent: (id, content) => {
    flushPendingEditorEdits();
    set((state) => ({
      files: state.files.map((f) =>
        f.id === id ? { ...f, content, isDirty: true } : f,
      ),
      contentGeneration: state.contentGeneration + 1,
      lastEditedFileId: id,
    }));
    useEditorTabsStore.getState().setDirty(id, true);
    scheduleAutoSave();
  },

  updateImageDataUrl: (id, dataUrl) => {
    set((state) => ({
      files: state.files.map((f) => (f.id === id ? { ...f, dataUrl } : f)),
    }));
  },

  setThreadOpen: (open) => set({ isThreadOpen: open }),

  setPdfData: (data, rootFileId?, compiledGeneration?) => {
    if (data) {
      const key = rootFileId ?? "__default__";
      _pdfBytesCache.set(key, data);
      _currentPdfRootId = key;
    } else if (rootFileId) {
      _pdfBytesCache.delete(rootFileId);
      if (_currentPdfRootId === rootFileId) _currentPdfRootId = null;
    } else {
      _currentPdfRootId = null;
    }
    if (rootFileId) {
      if (data) {
        const s = get();
        const compileErrorCache = new Map(s.compileErrorCache);
        const lastCompiledGenerations = new Map(s.lastCompiledGenerations);
        compileErrorCache.delete(rootFileId);
        // Record only the generation the caller actually built. Stamping
        // `s.contentGeneration` here would claim every edit made while the
        // build was running, which both skips the rebuild those edits need and
        // reports a stale PDF as current.
        if (typeof compiledGeneration === "number") {
          lastCompiledGenerations.set(rootFileId, compiledGeneration);
        } else {
          lastCompiledGenerations.delete(rootFileId);
        }
        set((prev) => ({
          pdfRevision: prev.pdfRevision + 1,
          compileError: null,
          compileErrorCache,
          lastCompiledGenerations,
        }));
      } else {
        set((prev) => ({
          pdfRevision: prev.pdfRevision + 1,
          compileError: null,
        }));
      }
    } else {
      set((prev) => ({
        pdfRevision: prev.pdfRevision + 1,
        compileError: null,
      }));
    }
  },

  setCompiledPageCount: (rootFileId, pageCount) => {
    const compiledPageCounts = new Map(get().compiledPageCounts);
    compiledPageCounts.set(rootFileId, pageCount);
    set({ compiledPageCounts });
  },

  setForwardSyncPulse: (pulse) => set({ forwardSyncPulse: pulse }),

  setCompileError: (error, rootFileId?) => {
    if (rootFileId) {
      const compileErrorCache = new Map(get().compileErrorCache);
      if (error) {
        compileErrorCache.set(rootFileId, error);
      } else {
        compileErrorCache.delete(rootFileId);
      }
      set({ compileError: error, compileErrorCache });
    } else {
      set({ compileError: error });
    }
  },

  setIsCompiling: (isCompiling) => set({ isCompiling }),
  setPendingRecompile: (pending) => set({ pendingRecompile: pending }),

  setIsSaving: (isSaving) => set({ isSaving }),

  setCursorPosition: (position) => set({ cursorPosition: position }),

  insertAtCursor: (text) => {
    flushPendingEditorEdits();
    const state = get();
    const activeFile = getActiveFile(state);
    if (!activeFile || activeFile.type === "image" || activeFile.type === "pdf")
      return;

    const content = activeFile.content ?? "";
    const { cursorPosition } = state;
    const newContent =
      content.slice(0, cursorPosition) + text + content.slice(cursorPosition);

    set({
      files: state.files.map((f) =>
        f.id === activeFile.id
          ? { ...f, content: newContent, isDirty: true }
          : f,
      ),
      cursorPosition: cursorPosition + text.length,
    });
  },

  replaceSelection: (start, end, text) => {
    flushPendingEditorEdits();
    const state = get();
    const activeFile = getActiveFile(state);
    if (!activeFile || activeFile.type === "image" || activeFile.type === "pdf")
      return;

    const content = activeFile.content ?? "";
    const newContent = content.slice(0, start) + text + content.slice(end);

    set({
      files: state.files.map((f) =>
        f.id === activeFile.id
          ? { ...f, content: newContent, isDirty: true }
          : f,
      ),
      cursorPosition: start + text.length,
    });
  },

  findAndReplace: (find, replace) => {
    flushPendingEditorEdits();
    const state = get();
    const activeFile = getActiveFile(state);
    if (!activeFile || activeFile.type === "image" || activeFile.type === "pdf")
      return false;

    const content = activeFile.content ?? "";
    if (!content.includes(find)) return false;

    const newContent = content.replace(find, replace);
    set({
      files: state.files.map((f) =>
        f.id === activeFile.id
          ? { ...f, content: newContent, isDirty: true }
          : f,
      ),
    });
    return true;
  },

  setInitialized: () => set({ initialized: true }),

  saveFile: async (id) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (!file || !file.isDirty || file.content == null || file.conflict) return;

    const snapshot = file.content;
    try {
      const result = await writeTexFileContent(file.absolutePath, snapshot, {
        expectedMtimeMs: file.diskMtimeMs,
        expectedSha256: file.diskSha256,
        force: false,
      });
      const nextSha256 = result?.sha256 ?? computeSha256Hex(snapshot);
      set((s) => ({
        files: s.files.map((f) =>
          f.id === id
            ? {
                ...f,
                isDirty: f.content === snapshot ? false : f.isDirty,
                diskMtimeMs: result?.mtimeMs ?? f.diskMtimeMs,
                diskSha256: nextSha256,
                conflict: null,
              }
            : f,
        ),
      }));
      const after = get().files.find((f) => f.id === id);
      if (after && !after.isDirty) {
        useEditorTabsStore.getState().setDirty(id, false);
      }
    } catch (err) {
      if (err instanceof WriteConflictError) {
        set((s) => ({
          files: s.files.map((f) =>
            f.id === id
              ? {
                  ...f,
                  conflict: {
                    diskContent: err.diskContent,
                    diskMtimeMs: err.diskMtimeMs,
                    diskSha256: err.diskSha256,
                    detectedAt: Date.now(),
                  },
                }
              : f,
          ),
          conflictModalOpen: true,
        }));
        return;
      }
      throw err;
    }
  },

  saveAllFiles: async () => {
    const state = get();
    const dirtyFiles = state.files.filter(
      (f) => f.isDirty && f.content != null && !f.conflict,
    );
    if (dirtyFiles.length === 0) return;

    const snapshots = new Map(dirtyFiles.map((f) => [f.id, f.content!]));
    const results = await Promise.allSettled(
      dirtyFiles.map((f) =>
        writeTexFileContent(f.absolutePath, snapshots.get(f.id)!, {
          expectedMtimeMs: f.diskMtimeMs,
          expectedSha256: f.diskSha256,
          force: false,
        }),
      ),
    );
    // Only mark successfully saved files as clean — and only if their content
    // hasn't changed since the write was initiated (keeps mid-save edits dirty).
    const savedMeta = new Map<string, { mtimeMs?: number; sha256: string }>();
    const conflicts = new Map<string, FileConflict>();

    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const file = dirtyFiles[i]!;
      if (r.status === "fulfilled") {
        const snapshot = snapshots.get(file.id)!;
        const sha256 = r.value?.sha256 ?? computeSha256Hex(snapshot);
        savedMeta.set(file.id, { mtimeMs: r.value?.mtimeMs, sha256 });
      } else if (r.reason instanceof WriteConflictError) {
        conflicts.set(file.id, {
          diskContent: r.reason.diskContent,
          diskMtimeMs: r.reason.diskMtimeMs,
          diskSha256: r.reason.diskSha256,
          detectedAt: Date.now(),
        });
      }
    }

    if (savedMeta.size > 0 || conflicts.size > 0) {
      set((s) => ({
        files: s.files.map((f) => {
          const saved = savedMeta.get(f.id);
          if (saved) {
            return {
              ...f,
              isDirty: snapshots.get(f.id) === f.content ? false : f.isDirty,
              diskMtimeMs: saved.mtimeMs ?? f.diskMtimeMs,
              diskSha256: saved.sha256,
              conflict: null,
            };
          }
          const conflict = conflicts.get(f.id);
          if (conflict) {
            return { ...f, conflict };
          }
          return f;
        }),
        ...(conflicts.size > 0 ? { conflictModalOpen: true } : {}),
      }));
      const currentFiles = get().files;
      for (const savedId of savedMeta.keys()) {
        const updated = currentFiles.find((f) => f.id === savedId);
        if (updated && !updated.isDirty) {
          useEditorTabsStore.getState().setDirty(savedId, false);
        }
      }
    }
  },

  saveCurrentFile: async () => {
    const state = get();
    await state.saveFile(state.activeFileId);
    // Manual save → immediate snapshot
    if (state.projectRoot) {
      try {
        await useHistoryStore
          .getState()
          .createSnapshot(state.projectRoot, "[manual] Save");
      } catch {
        // Snapshot failure should not break save
      }
    }
  },

  createNewFile: async (name, type, folder) => {
    const state = get();
    if (!state.projectRoot) return;

    const relativePath = folder ? `${folder}/${name}` : name;
    const isTexFile = name.endsWith(".tex") || name.endsWith(".ltx");
    const content = isTexFile
      ? `\\documentclass{article}\n\n\\begin{document}\n\n% Your content here\n\n\\end{document}\n`
      : "";

    const fullPath = await createFileOnDisk(
      state.projectRoot,
      relativePath,
      content,
    );
    const diskSha256 = type !== "image" ? computeSha256Hex(content) : undefined;

    set((s) => ({
      files: [
        ...s.files,
        {
          id: relativePath,
          name,
          relativePath,
          absolutePath: fullPath,
          type,
          content: type !== "image" ? content : undefined,
          isDirty: false,
          diskMtimeMs: Date.now(),
          diskSha256,
          conflict: null,
        },
      ],
      activeFileId: relativePath,
    }));
  },

  createFolder: async (name, parentFolder) => {
    const state = get();
    if (!state.projectRoot) return;

    const relativePath = parentFolder ? `${parentFolder}/${name}` : name;
    const absolutePath = await join(state.projectRoot, relativePath);
    await createDirectory(absolutePath);
    set((s) => ({
      folders: [...s.folders, relativePath],
    }));
  },

  importFiles: async (sourcePaths, targetFolder) => {
    const state = get();
    if (!state.projectRoot) return [];

    const importedPaths: string[] = [];
    for (const sourcePath of sourcePaths) {
      // Handle staged browser files as well as Unix (/) and Windows (\) paths
      const fileName = isStagedBrowserFilePath(sourcePath)
        ? stagedBrowserFileName(sourcePath)
        : sourcePath.split(/[/\\]/).pop() || sourcePath;
      const targetName = targetFolder
        ? `${targetFolder}/${fileName}`
        : fileName;
      // copyFileToProject returns the actual (possibly deduplicated) relative path
      const actualName = await copyFileToProject(
        state.projectRoot,
        sourcePath,
        targetName,
      );
      importedPaths.push(actualName);
    }
    await state.refreshFiles();
    return importedPaths;
  },

  moveFile: async (fileId, targetFolder) => {
    const state = get();
    const file = state.files.find((f) => f.id === fileId);
    if (!file || !state.projectRoot) return;

    const desiredPath = targetFolder
      ? `${targetFolder}/${file.name}`
      : file.name;
    if (desiredPath === file.relativePath) return;

    // Auto-deduplicate if a file with the same name exists in the target
    const newRelativePath = await getUniqueTargetName(
      state.projectRoot,
      desiredPath,
    );
    const newAbsPath = await join(state.projectRoot, newRelativePath);
    await renameFileOnDisk(file.absolutePath, newAbsPath);

    const newName = newRelativePath.split(/[/\\]/).pop() || file.name;
    migratePdfBytesKey(fileId, newRelativePath);
    set((s) => {
      const compileErrorCache = migrateCacheKey(
        s.compileErrorCache,
        fileId,
        newRelativePath,
      );
      const lastCompiledGenerations = migrateCacheKey(
        s.lastCompiledGenerations,
        fileId,
        newRelativePath,
      );
      const compiledPageCounts = migrateCacheKey(
        s.compiledPageCounts,
        fileId,
        newRelativePath,
      );
      return {
        files: s.files.map((f) =>
          f.id === fileId
            ? {
                ...f,
                name: newName,
                relativePath: newRelativePath,
                absolutePath: newAbsPath,
                id: newRelativePath,
              }
            : f,
        ),
        activeFileId:
          s.activeFileId === fileId ? newRelativePath : s.activeFileId,
        compileErrorCache,
        lastCompiledGenerations,
        compiledPageCounts,
      };
    });
  },

  moveFolder: async (folderPath, targetFolder) => {
    const state = get();
    if (!state.projectRoot) return;

    const folderName = folderPath.split(/[/\\]/).pop()!;
    const newFolderPath = targetFolder
      ? `${targetFolder}/${folderName}`
      : folderName;
    if (newFolderPath === folderPath) return;
    // Prevent moving a folder into itself
    if (newFolderPath.startsWith(`${folderPath}/`)) return;

    const oldAbsPath = await join(state.projectRoot, folderPath);
    const newAbsPath = await join(state.projectRoot, newFolderPath);
    if (!isBrowserProjectPath(state.projectRoot) && isTauri()) {
      await stopProjectWatcher(true);
      set({ isWatcherActive: false });
    }
    try {
      await renameFileOnDisk(oldAbsPath, newAbsPath);
    } catch (err) {
      if (!isBrowserProjectPath(state.projectRoot) && isTauri()) {
        const restarted = await startProjectWatcher(
          state.projectRoot,
          openSeq,
          async (event) => {
            await get().applyFsChanges(event);
          },
        );
        set({ isWatcherActive: restarted });
      }
      throw err;
    }

    // Reload project to pick up all new paths
    await state.openProject(state.projectRoot);
  },

  reloadFile: async (relativePath) => {
    const state = get();
    const file = state.files.find((f) => f.relativePath === relativePath);
    if (!file) return;

    if (file.type === "tex" || file.type === "typst" || file.type === "bib") {
      const content = await readTexFileContent(file.absolutePath);
      const diskSha256 = computeSha256Hex(content);
      if (content === file.content && !file.isDirty && !file.conflict) return;
      set((s) => ({
        files: s.files.map((f) =>
          f.id === file.id
            ? { ...f, content, isDirty: false, diskSha256, conflict: null }
            : f,
        ),
        contentGeneration: s.contentGeneration + 1,
      }));
    }
  },

  applyReplacedFiles: (updatedContents) => {
    const entries = Object.entries(updatedContents);
    if (entries.length === 0) return;
    const normalized = new Map<string, string>();
    for (const [relPath, content] of entries) {
      normalized.set(normalizeRelativePath(relPath), content);
    }
    set((s) => {
      let changed = false;
      const nextFiles = s.files.map((f) => {
        const key = normalizeRelativePath(f.relativePath);
        const nextContent = normalized.get(key);
        if (nextContent === undefined) return f;
        // Keep intentionally unloaded large files unloaded; sync all loaded buffers.
        if (
          f.content === undefined &&
          (f.fileSize ?? 0) > LARGE_FILE_THRESHOLD
        ) {
          return f;
        }
        if (f.content === nextContent && !f.isDirty) return f;
        changed = true;
        return { ...f, content: nextContent, isDirty: false };
      });
      if (!changed) return s;
      return {
        files: nextFiles,
        contentGeneration: s.contentGeneration + 1,
      };
    });
  },

  applyFsChanges: async (event) => {
    const initial = get();
    if (!initial.projectRoot) return;
    if (
      normalizeProjectRoot(event.rootPath) !==
      normalizeProjectRoot(initial.projectRoot)
    ) {
      return;
    }

    const deletedSet = new Set(event.deleted.map(normalizeRelativePath));
    const upsertedPaths = new Set<string>();
    for (const rel of [...event.created, ...event.changed]) {
      const norm = normalizeRelativePath(rel);
      if (norm && !deletedSet.has(norm)) {
        upsertedPaths.add(norm);
      }
    }

    const existingMap = new Map(initial.files.map((f) => [f.relativePath, f]));

    interface QueuedRead {
      relativePath: string;
      absolutePath: string;
      type: ProjectFileType;
      isNew: boolean;
      needsRead: boolean;
    }

    const queued: QueuedRead[] = [];
    for (const relPath of upsertedPaths) {
      const existing = existingMap.get(relPath);
      if (existing) {
        if (isTextContent(existing.type)) {
          const isSkippedLarge =
            existing.type === "other" &&
            existing.content === undefined &&
            (existing.fileSize ?? 0) > LARGE_FILE_THRESHOLD;
          if (!isSkippedLarge) {
            queued.push({
              relativePath: relPath,
              absolutePath: existing.absolutePath,
              type: existing.type,
              isNew: false,
              needsRead: true,
            });
          }
        }
      } else {
        const name = relPath.split("/").pop() || relPath;
        const type = getProjectFileType(name);
        if (!type) continue;
        const absolutePath = await join(initial.projectRoot, relPath);
        queued.push({
          relativePath: relPath,
          absolutePath,
          type,
          isNew: true,
          needsRead: isTextContent(type),
        });
      }
    }

    const readResults = new Map<string, { content: string; sha256: string }>();
    const filesToRead = queued.filter((q) => q.needsRead);
    await readTextFilesConcurrently(filesToRead, async (item) => {
      try {
        const content = await readTexFileContent(item.absolutePath);
        const sha256 = computeSha256Hex(content);
        readResults.set(item.relativePath, { content, sha256 });
      } catch {
        /* keep previous content or skip unreadable file */
      }
    });

    let scannedFolders: string[] | null = null;
    if (event.rescanFolders) {
      try {
        const scan = await scanProjectFolder(initial.projectRoot);
        scannedFolders = scan.folders;
      } catch {
        /* ignore folder scan failure */
      }
    }

    const current = get();
    if (
      !current.projectRoot ||
      normalizeProjectRoot(current.projectRoot) !==
        normalizeProjectRoot(event.rootPath)
    ) {
      return;
    }

    const isDeletedPath = (relPath: string): boolean => {
      if (deletedSet.has(relPath)) return true;
      for (const del of deletedSet) {
        if (relPath.startsWith(`${del}/`)) return true;
      }
      return false;
    };

    let filesChanged = false;
    let contentOrSourceChanged = false;
    let openedConflictModal = false;
    const nextFiles: ProjectFile[] = [];
    const seenPaths = new Set<string>();

    for (const file of current.files) {
      if (isDeletedPath(file.relativePath)) {
        if (file.isDirty) {
          // Keep dirty files that were deleted from disk (user hasn't saved yet)
          nextFiles.push(file);
          seenPaths.add(file.relativePath);
        } else {
          filesChanged = true;
          if (file.type !== "pdf") {
            contentOrSourceChanged = true;
          }
        }
        continue;
      }

      seenPaths.add(file.relativePath);
      const readEntry = readResults.get(file.relativePath);
      if (readEntry) {
        if (file.isDirty) {
          if (readEntry.content === file.content) {
            if (file.conflict || file.diskSha256 !== readEntry.sha256) {
              nextFiles.push({
                ...file,
                diskSha256: readEntry.sha256,
                conflict: null,
              });
              filesChanged = true;
              continue;
            }
          } else if (!file.diskSha256 || readEntry.sha256 !== file.diskSha256) {
            const conflictChanged =
              !file.conflict ||
              file.conflict.diskSha256 !== readEntry.sha256 ||
              file.conflict.diskContent !== readEntry.content;
            if (conflictChanged) {
              nextFiles.push({
                ...file,
                conflict: {
                  diskContent: readEntry.content,
                  diskSha256: readEntry.sha256,
                  detectedAt: Date.now(),
                },
              });
              filesChanged = true;
              openedConflictModal = true;
              continue;
            }
          }
        } else if (readEntry.content !== file.content) {
          nextFiles.push({
            ...file,
            content: readEntry.content,
            diskSha256: readEntry.sha256,
            conflict: null,
          });
          filesChanged = true;
          contentOrSourceChanged = true;
          continue;
        }
      }
      // Preserve exact ProjectFile reference for unchanged files.
      nextFiles.push(file);
    }

    const addedFolders = new Set<string>();
    for (const item of queued) {
      if (!item.isNew || seenPaths.has(item.relativePath)) continue;
      const name = item.relativePath.split("/").pop() || item.relativePath;
      const readEntry = readResults.get(item.relativePath);
      const pf: ProjectFile = {
        id: item.relativePath,
        name,
        relativePath: item.relativePath,
        absolutePath: item.absolutePath,
        type: item.type,
        isDirty: false,
        fileSize: 0,
        conflict: null,
        ...(item.needsRead && readEntry
          ? { content: readEntry.content, diskSha256: readEntry.sha256 }
          : {}),
      };
      nextFiles.push(pf);
      seenPaths.add(item.relativePath);
      filesChanged = true;
      if (item.type !== "pdf") {
        contentOrSourceChanged = true;
      }
      for (const parent of parentFoldersOf(item.relativePath)) {
        addedFolders.add(parent);
      }
    }

    let nextFolders: string[];
    if (scannedFolders !== null) {
      nextFolders = scannedFolders;
    } else {
      const folderSet = new Set(
        current.folders.filter((folder) => !isDeletedPath(folder)),
      );
      for (const folder of addedFolders) {
        folderSet.add(folder);
      }
      nextFolders = Array.from(folderSet).sort();
    }

    const foldersChanged = !stringArraysEqual(current.folders, nextFolders);
    const newActiveId = nextFiles.some((f) => f.id === current.activeFileId)
      ? current.activeFileId
      : (nextFiles[0]?.id ?? "");
    const activeChanged = newActiveId !== current.activeFileId;

    if (
      !filesChanged &&
      !foldersChanged &&
      !activeChanged &&
      !openedConflictModal
    ) {
      return;
    }

    set((s) => ({
      ...(filesChanged ? { files: nextFiles } : {}),
      ...(foldersChanged ? { folders: nextFolders } : {}),
      ...(activeChanged ? { activeFileId: newActiveId } : {}),
      ...(contentOrSourceChanged
        ? { contentGeneration: s.contentGeneration + 1 }
        : {}),
      ...(openedConflictModal ? { conflictModalOpen: true } : {}),
    }));
  },

  refreshFiles: async () => {
    const { projectRoot } = get();
    if (!projectRoot) return;
    const startOpenSeq = openSeq;

    const { files: fsFiles, folders: fsFolders } =
      await scanProjectFolder(projectRoot);
    const afterScanRoot = get().projectRoot;
    if (
      openSeq !== startOpenSeq ||
      !afterScanRoot ||
      normalizeProjectRoot(afterScanRoot) !== normalizeProjectRoot(projectRoot)
    ) {
      return;
    }

    const snapshotExistingMap = new Map(
      get().files.map((f) => [f.relativePath, f]),
    );
    const readTargets: Array<{ relativePath: string; absolutePath: string }> =
      [];

    for (const fsFile of fsFiles) {
      const existing = snapshotExistingMap.get(fsFile.relativePath);
      if (existing) {
        if (isTextContent(existing.type)) {
          const isLargeNonEssential =
            existing.type === "other" && fsFile.fileSize > LARGE_FILE_THRESHOLD;
          // Only reload/check if it was previously loaded (not a skipped large file)
          if (!isLargeNonEssential || existing.content !== undefined) {
            readTargets.push({
              relativePath: fsFile.relativePath,
              absolutePath: existing.absolutePath,
            });
          }
        }
      } else {
        const isLargeNonEssential =
          fsFile.type === "other" && fsFile.fileSize > LARGE_FILE_THRESHOLD;
        if (isTextContent(fsFile.type) && !isLargeNonEssential) {
          readTargets.push({
            relativePath: fsFile.relativePath,
            absolutePath: fsFile.absolutePath,
          });
        }
      }
    }

    const readContents = new Map<string, { content: string; sha256: string }>();
    await readTextFilesConcurrently(readTargets, async (target) => {
      try {
        const content = await readTexFileContent(target.absolutePath);
        const sha256 = computeSha256Hex(content);
        readContents.set(target.relativePath, { content, sha256 });
      } catch {
        /* keep previous content for existing files / skip unreadable new files */
      }
    });

    const current = get();
    if (
      openSeq !== startOpenSeq ||
      !current.projectRoot ||
      normalizeProjectRoot(current.projectRoot) !==
        normalizeProjectRoot(projectRoot)
    ) {
      return;
    }

    const currentExistingMap = new Map(
      current.files.map((f) => [f.relativePath, f]),
    );
    const diskPaths = new Set(fsFiles.map((f) => f.relativePath));
    const merged: ProjectFile[] = [];
    let openedConflictModal = false;

    for (const fsFile of fsFiles) {
      const existing = currentExistingMap.get(fsFile.relativePath);

      if (existing) {
        if (existing.isDirty) {
          const readEntry = readContents.get(fsFile.relativePath);
          if (readEntry) {
            if (readEntry.content === existing.content) {
              if (
                existing.conflict ||
                existing.diskSha256 !== readEntry.sha256 ||
                existing.diskMtimeMs !== fsFile.mtimeMs
              ) {
                merged.push({
                  ...existing,
                  diskMtimeMs: fsFile.mtimeMs ?? existing.diskMtimeMs,
                  diskSha256: readEntry.sha256,
                  conflict: null,
                });
              } else {
                merged.push(existing);
              }
            } else if (
              !existing.diskSha256 ||
              readEntry.sha256 !== existing.diskSha256
            ) {
              const conflictChanged =
                !existing.conflict ||
                existing.conflict.diskSha256 !== readEntry.sha256 ||
                existing.conflict.diskContent !== readEntry.content;
              if (conflictChanged) {
                merged.push({
                  ...existing,
                  conflict: {
                    diskContent: readEntry.content,
                    diskMtimeMs: fsFile.mtimeMs,
                    diskSha256: readEntry.sha256,
                    detectedAt: Date.now(),
                  },
                });
                openedConflictModal = true;
              } else {
                merged.push(existing);
              }
            } else {
              merged.push(existing);
            }
          } else {
            merged.push(existing);
          }
        } else {
          const readEntry = readContents.get(fsFile.relativePath);
          const hasReadContent = readEntry !== undefined;
          const nextContent = hasReadContent
            ? readEntry.content
            : existing.content;
          const contentDiffers =
            hasReadContent && nextContent !== existing.content;
          const metadataDiffers =
            existing.fileSize !== fsFile.fileSize ||
            existing.absolutePath !== fsFile.absolutePath ||
            existing.type !== fsFile.type ||
            (fsFile.mtimeMs !== undefined &&
              existing.diskMtimeMs !== undefined &&
              existing.diskMtimeMs !== fsFile.mtimeMs);

          if (!contentDiffers && !metadataDiffers) {
            // Preserve exact ProjectFile object reference when unchanged.
            merged.push(existing);
          } else {
            merged.push({
              ...existing,
              absolutePath: fsFile.absolutePath,
              type: fsFile.type,
              fileSize: fsFile.fileSize,
              diskMtimeMs: fsFile.mtimeMs ?? existing.diskMtimeMs,
              ...(hasReadContent
                ? { content: nextContent, diskSha256: readEntry.sha256 }
                : {}),
            });
          }
        }
      } else {
        // New file on disk
        // Images render via getAssetUrl; dataUrls load on demand (crop flow).
        const readEntry = readContents.get(fsFile.relativePath);
        const pf: ProjectFile = {
          id: fsFile.relativePath,
          name: fsFile.relativePath.split(/[/\\]/).pop() || fsFile.relativePath,
          relativePath: fsFile.relativePath,
          absolutePath: fsFile.absolutePath,
          type: fsFile.type,
          isDirty: false,
          fileSize: fsFile.fileSize,
          diskMtimeMs: fsFile.mtimeMs,
          conflict: null,
          ...(readEntry
            ? { content: readEntry.content, diskSha256: readEntry.sha256 }
            : {}),
        };
        merged.push(pf);
      }
    }

    // Keep dirty files that were deleted from disk (user hasn't saved yet)
    for (const f of current.files) {
      if (!diskPaths.has(f.relativePath) && f.isDirty) {
        merged.push(f);
      }
    }

    const filesChanged =
      merged.length !== current.files.length ||
      merged.some((f, idx) => f !== current.files[idx]);
    const foldersChanged = !stringArraysEqual(current.folders, fsFolders);
    const newActiveId = merged.some((f) => f.id === current.activeFileId)
      ? current.activeFileId
      : (merged[0]?.id ?? "");
    const activeChanged = newActiveId !== current.activeFileId;

    if (
      !filesChanged &&
      !foldersChanged &&
      !activeChanged &&
      !openedConflictModal
    ) {
      return;
    }

    set((s) => ({
      ...(filesChanged ? { files: merged } : {}),
      ...(foldersChanged ? { folders: fsFolders } : {}),
      ...(activeChanged ? { activeFileId: newActiveId } : {}),
      ...(openedConflictModal ? { conflictModalOpen: true } : {}),
      contentGeneration: s.contentGeneration + 1,
    }));
  },

  loadFileContent: async (id) => {
    const state = get();
    const file = state.files.find((f) => f.id === id);
    if (!file || file.content !== undefined) return; // already loaded
    try {
      const content = await readTexFileContent(file.absolutePath);
      const diskSha256 = computeSha256Hex(content);
      set((s) => ({
        files: s.files.map((f) =>
          f.id === id ? { ...f, content, diskSha256 } : f,
        ),
      }));
    } catch {
      const diskSha256 = computeSha256Hex("");
      set((s) => ({
        files: s.files.map((f) =>
          f.id === id ? { ...f, content: "", diskSha256 } : f,
        ),
      }));
    }
  },

  get fileName() {
    const activeFile = getActiveFile(get());
    return activeFile?.name ?? "main.tex";
  },

  get content() {
    const activeFile = getActiveFile(get());
    return activeFile?.content ?? "";
  },

  setFileName: (name) => {
    const state = get();
    set({
      files: state.files.map((f) =>
        f.id === state.activeFileId ? { ...f, name } : f,
      ),
    });
  },

  setContent: (content) => {
    const state = get();
    set({
      files: state.files.map((f) =>
        f.id === state.activeFileId ? { ...f, content, isDirty: true } : f,
      ),
      contentGeneration: state.contentGeneration + 1,
    });
    scheduleAutoSave();
  },
}));

storeRef = useDocumentStore;

// Sync dirty and conflict counts to the Tauri Rust backend so native OS close
// requests (`WindowEvent::CloseRequested`) can be intercepted without a race.
let lastSyncedDirtyCount = -1;
let lastSyncedConflictCount = -1;

useDocumentStore.subscribe((state) => {
  if (!isTauri()) return;
  let dirtyCount = 0;
  let conflictCount = 0;
  for (const file of state.files) {
    if (file.isDirty) dirtyCount += 1;
    if (file.conflict) conflictCount += 1;
  }
  if (
    dirtyCount === lastSyncedDirtyCount &&
    conflictCount === lastSyncedConflictCount
  ) {
    return;
  }
  lastSyncedDirtyCount = dirtyCount;
  lastSyncedConflictCount = conflictCount;
  void Promise.resolve(
    invoke("set_unsaved_state", { dirtyCount, conflictCount }),
  ).catch(() => {
    // Ignore IPC errors in non-Tauri / test environments.
  });
});
