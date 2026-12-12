import { useCallback, useSyncExternalStore } from "react";

type Listener = () => void;

const _buffers = new Map<string, string>();
const _dirtyFiles = new Set<string>();
let _contentGeneration = 0;
let _lastEditedFileId: string | null = null;
let _cursorPosition = 0;

const _fileContentListeners = new Map<string, Set<Listener>>();
const _fileDirtyListeners = new Map<string, Set<Listener>>();
const _anyContentListeners = new Set<Listener>();
const _cursorListeners = new Set<Listener>();

function emitSet(listeners: Set<Listener> | undefined): void {
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

function emitFileContent(fileId: string): void {
  emitSet(_fileContentListeners.get(fileId));
}

function emitFileDirty(fileId: string): void {
  emitSet(_fileDirtyListeners.get(fileId));
}

function emitAnyContentChange(): void {
  emitSet(_anyContentListeners);
}

function emitCursor(): void {
  emitSet(_cursorListeners);
}

function emitAllFileListeners(): void {
  for (const listeners of Array.from(_fileContentListeners.values())) {
    emitSet(listeners);
  }
  for (const listeners of Array.from(_fileDirtyListeners.values())) {
    emitSet(listeners);
  }
}

/**
 * Imperative registry for hot document text buffers, dirty flags, content
 * generation counters, and active cursor offsets.
 *
 * Kept outside Zustand (like `_pdfBytesCache`) so keystrokes and cursor
 * movement never trigger `useDocumentStore` notifications or workspace-wide
 * React reconciliation.
 */
export const documentBufferRegistry = {
  getContent(fileId: string): string | undefined {
    return _buffers.get(fileId);
  },

  hasContent(fileId: string): boolean {
    return _buffers.has(fileId);
  },

  isDirty(fileId: string): boolean {
    return _dirtyFiles.has(fileId);
  },

  hasAnyDirty(): boolean {
    return _dirtyFiles.size > 0;
  },

  getDirtyFileIds(): string[] {
    return Array.from(_dirtyFiles);
  },

  getContentGeneration(): number {
    return _contentGeneration;
  },

  getLastEditedFileId(): string | null {
    return _lastEditedFileId;
  },

  getCursorPosition(): number {
    return _cursorPosition;
  },

  /**
   * Load or replace a file's buffer from disk, creation, or test seeding.
   * Does not mark the file dirty unless `options.isDirty` is true.
   */
  loadBuffer(
    fileId: string,
    content: string,
    options?: { isDirty?: boolean; bumpGeneration?: boolean },
  ): void {
    const prevHad = _buffers.has(fileId);
    const prevContent = _buffers.get(fileId);
    const prevDirty = _dirtyFiles.has(fileId);
    const nextDirty = options?.isDirty ?? false;

    _buffers.set(fileId, content);
    if (nextDirty) {
      _dirtyFiles.add(fileId);
    } else {
      _dirtyFiles.delete(fileId);
    }

    const contentChanged = !prevHad || prevContent !== content;
    const dirtyChanged = prevDirty !== nextDirty;

    if (options?.bumpGeneration) {
      _contentGeneration += 1;
    }

    if (contentChanged) {
      emitFileContent(fileId);
    }
    if (dirtyChanged) {
      emitFileDirty(fileId);
    }
    if (contentChanged || options?.bumpGeneration) {
      emitAnyContentChange();
    }
  },

  /**
   * Update a file's buffer from user typing or programmatic edits.
   * Marks the file dirty, bumps `contentGeneration`, and notifies subscribers.
   */
  updateBuffer(
    fileId: string,
    content: string,
    options?: { trackLastEdited?: boolean; markDirty?: boolean },
  ): void {
    const prevHad = _buffers.has(fileId);
    const prevContent = _buffers.get(fileId);
    const prevDirty = _dirtyFiles.has(fileId);
    const nextDirty = options?.markDirty ?? true;

    _buffers.set(fileId, content);
    if (nextDirty) {
      _dirtyFiles.add(fileId);
    } else {
      _dirtyFiles.delete(fileId);
    }
    _contentGeneration += 1;
    if (options?.trackLastEdited !== false) {
      _lastEditedFileId = fileId;
    }

    if (!prevHad || prevContent !== content) {
      emitFileContent(fileId);
    }
    if (prevDirty !== nextDirty) {
      emitFileDirty(fileId);
    }
    emitAnyContentChange();
  },

  /**
   * Mark a file clean after saving. When `expectedSnapshot` is provided, only
   * clears the dirty flag if the current buffer still equals `expectedSnapshot`
   * (preserving edits made while the save was in flight).
   */
  markClean(fileId: string, expectedSnapshot?: string): boolean {
    if (
      expectedSnapshot !== undefined &&
      _buffers.get(fileId) !== expectedSnapshot
    ) {
      return false;
    }
    const wasDirty = _dirtyFiles.delete(fileId);
    if (wasDirty) {
      emitFileDirty(fileId);
    }
    return true;
  },

  markDirty(fileId: string, dirty: boolean): void {
    const wasDirty = _dirtyFiles.has(fileId);
    if (wasDirty === dirty) return;
    if (dirty) {
      _dirtyFiles.add(fileId);
    } else {
      _dirtyFiles.delete(fileId);
    }
    emitFileDirty(fileId);
  },

  setCursorPosition(position: number): void {
    if (_cursorPosition === position) return;
    _cursorPosition = position;
    emitCursor();
  },

  bumpContentGeneration(lastEditedFileId?: string | null): number {
    _contentGeneration += 1;
    if (lastEditedFileId !== undefined) {
      _lastEditedFileId = lastEditedFileId;
    }
    emitAnyContentChange();
    return _contentGeneration;
  },

  setContentGeneration(generation: number): void {
    if (_contentGeneration === generation) return;
    _contentGeneration = generation;
    emitAnyContentChange();
  },

  setLastEditedFileId(fileId: string | null): void {
    _lastEditedFileId = fileId;
  },

  renameBuffer(oldId: string, newId: string): void {
    if (oldId === newId) return;
    const hadContent = _buffers.has(oldId);
    const content = _buffers.get(oldId);
    const wasDirty = _dirtyFiles.has(oldId);

    if (hadContent && content !== undefined) {
      _buffers.delete(oldId);
      _buffers.set(newId, content);
    } else {
      _buffers.delete(newId);
    }

    if (wasDirty) {
      _dirtyFiles.delete(oldId);
      _dirtyFiles.add(newId);
    } else {
      _dirtyFiles.delete(newId);
    }

    if (_lastEditedFileId === oldId) {
      _lastEditedFileId = newId;
    }

    emitFileContent(oldId);
    emitFileContent(newId);
    if (wasDirty) {
      emitFileDirty(oldId);
      emitFileDirty(newId);
    }
    if (hadContent) {
      emitAnyContentChange();
    }
  },

  deleteBuffer(fileId: string): void {
    const hadContent = _buffers.delete(fileId);
    const wasDirty = _dirtyFiles.delete(fileId);
    if (_lastEditedFileId === fileId) {
      _lastEditedFileId = null;
    }
    if (hadContent) {
      emitFileContent(fileId);
    }
    if (wasDirty) {
      emitFileDirty(fileId);
    }
  },

  clear(): void {
    const hadBuffers = _buffers.size > 0;
    const hadDirty = _dirtyFiles.size > 0;
    const cursorChanged = _cursorPosition !== 0;

    _buffers.clear();
    _dirtyFiles.clear();
    _cursorPosition = 0;
    _lastEditedFileId = null;

    if (hadBuffers || hadDirty) {
      emitAllFileListeners();
      emitAnyContentChange();
    }
    if (cursorChanged) {
      emitCursor();
    }
  },

  subscribeFileContent(fileId: string, listener: Listener): () => void {
    let set = _fileContentListeners.get(fileId);
    if (!set) {
      set = new Set();
      _fileContentListeners.set(fileId, set);
    }
    set.add(listener);
    return () => {
      const current = _fileContentListeners.get(fileId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        _fileContentListeners.delete(fileId);
      }
    };
  },

  subscribeFileDirty(fileId: string, listener: Listener): () => void {
    let set = _fileDirtyListeners.get(fileId);
    if (!set) {
      set = new Set();
      _fileDirtyListeners.set(fileId, set);
    }
    set.add(listener);
    return () => {
      const current = _fileDirtyListeners.get(fileId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        _fileDirtyListeners.delete(fileId);
      }
    };
  },

  subscribeCursor(listener: Listener): () => void {
    _cursorListeners.add(listener);
    return () => {
      _cursorListeners.delete(listener);
    };
  },

  subscribeAnyContentChange(listener: Listener): () => void {
    _anyContentListeners.add(listener);
    return () => {
      _anyContentListeners.delete(listener);
    };
  },
};

/**
 * Helper for pure functions that accept `ProjectFile` objects (and optional
 * inline `content` in standalone unit tests): prefers the live buffer in
 * `documentBufferRegistry`, falling back to `file.content`.
 */
export function getFileContent(
  file: { id: string; content?: string } | null | undefined,
): string | undefined {
  if (!file) return undefined;
  const buffered = documentBufferRegistry.getContent(file.id);
  return buffered !== undefined ? buffered : file.content;
}

const noopUnsubscribe = () => {};

/** Subscribe to a single file's text buffer via `useSyncExternalStore`. */
export function useFileContent(
  fileId: string | null | undefined,
): string | undefined {
  const subscribe = useCallback(
    (onStoreChange: Listener) =>
      fileId
        ? documentBufferRegistry.subscribeFileContent(fileId, onStoreChange)
        : noopUnsubscribe,
    [fileId],
  );
  const getSnapshot = useCallback(
    () => (fileId ? documentBufferRegistry.getContent(fileId) : undefined),
    [fileId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Subscribe only to whether a file's buffer is loaded (boolean).
 * Never re-renders on text edits — only flips when a skipped large file loads.
 */
export function useHasFileContent(fileId: string | null | undefined): boolean {
  const subscribe = useCallback(
    (onStoreChange: Listener) =>
      fileId
        ? documentBufferRegistry.subscribeFileContent(fileId, onStoreChange)
        : noopUnsubscribe,
    [fileId],
  );
  const getSnapshot = useCallback(
    () => (fileId ? documentBufferRegistry.hasContent(fileId) : false),
    [fileId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribe to a single file's dirty flag via `useSyncExternalStore`. */
export function useFileDirty(fileId: string | null | undefined): boolean {
  const subscribe = useCallback(
    (onStoreChange: Listener) =>
      fileId
        ? documentBufferRegistry.subscribeFileDirty(fileId, onStoreChange)
        : noopUnsubscribe,
    [fileId],
  );
  const getSnapshot = useCallback(
    () => (fileId ? documentBufferRegistry.isDirty(fileId) : false),
    [fileId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribe to the active editor cursor offset via `useSyncExternalStore`. */
export function useCursorPosition(): number {
  return useSyncExternalStore(
    documentBufferRegistry.subscribeCursor,
    documentBufferRegistry.getCursorPosition,
    documentBufferRegistry.getCursorPosition,
  );
}

/** Subscribe to the global content generation counter via `useSyncExternalStore`. */
export function useContentGeneration(): number {
  return useSyncExternalStore(
    documentBufferRegistry.subscribeAnyContentChange,
    documentBufferRegistry.getContentGeneration,
    documentBufferRegistry.getContentGeneration,
  );
}
