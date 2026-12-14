import { getCurrentWebview } from "@tauri-apps/api/webview";
import { stageBrowserFile } from "@/lib/browser-project/attachment-staging";
import {
  type BrowserDropFile,
  collectBrowserDropFiles,
  hasBrowserFileDrag,
} from "@/lib/browser-project/drag-drop";
import { isTauri } from "./is-tauri";

export interface DragDropPosition {
  /** Logical (CSS) pixel X coordinate. */
  x: number;
  /** Logical (CSS) pixel Y coordinate. */
  y: number;
}

export interface FileDragDropHandlers {
  /**
   * Optional predicate checked before reacting to drag/drop events.
   * When it returns false, dragover/drop are ignored.
   */
  canHandle?: () => boolean;
  /**
   * Optional predicate controlling whether browser `dragenter`/`dragover`
   * should call `event.preventDefault()`. Defaults to `true` for file drags.
   * Useful when a surface (like the LaTeX editor) only claims drops over a
   * specific sub-region and must leave other drags untouched.
   */
  shouldPreventDefault?: (
    position: DragDropPosition,
    event: DragEvent,
  ) => boolean;
  /** Called on drag enter / drag over with logical CSS coordinates. */
  onEnterOrOver?: (position: DragDropPosition | null) => void;
  /** Called when the drag leaves the window or drop target. */
  onLeave?: () => void;
  /**
   * Optional synchronous hook invoked during a browser `drop` event before
   * async `collectBrowserDropFiles` runs. Return `false` to skip handling this
   * drop (or use it to synchronously claim a shared drop flag).
   */
  onBeforeBrowserDrop?: (
    position: DragDropPosition,
    event: DragEvent,
  ) => boolean | void;
  /**
   * Called with native OS paths (in Tauri) or staged `browser-file://` paths
   * (in browser preview when `onDropBrowserFiles` is not provided).
   */
  onDropPaths?: (
    paths: string[],
    position: DragDropPosition | null,
  ) => void | Promise<void>;
  /**
   * Optional browser-only drop handler receiving raw `BrowserDropFile[]`
   * (including relative paths for dropped folders / zip archives).
   * When provided, browser drops call this instead of staging into `onDropPaths`.
   */
  onDropBrowserFiles?: (
    files: BrowserDropFile[],
    position: DragDropPosition,
  ) => void | Promise<void>;
}

function toLogicalPosition(
  position?: { x: number; y: number } | null,
): DragDropPosition | null {
  if (!position) return null;
  const dpr =
    typeof window !== "undefined" && window.devicePixelRatio
      ? window.devicePixelRatio
      : 1;
  return {
    x: position.x / dpr,
    y: position.y / dpr,
  };
}

/**
 * Unified cross-runtime file drag-and-drop listener.
 *
 * - Inside Tauri, subscribes to `getCurrentWebview().onDragDropEvent(...)` and
 *   guards HTML5 `drop` events with `if (isTauri()) return` so drops are never
 *   double-handled.
 * - Inside browser preview, handles HTML5 `dragenter`/`dragover`/`dragleave`/
 *   `drop` via `collectBrowserDropFiles` and stages dropped files when the
 *   caller consumes `onDropPaths`.
 */
export function subscribeFileDragDrop(
  handlers: FileDragDropHandlers,
): () => void {
  let unlisten: (() => void) | undefined;
  let cancelled = false;

  const isAllowed = () => (handlers.canHandle ? handlers.canHandle() : true);

  if (isTauri()) {
    try {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (cancelled) return;
          const payload = event.payload as {
            type: string;
            paths?: string[];
            position?: { x: number; y: number };
          };
          const pos = toLogicalPosition(payload.position);

          if (payload.type === "enter" || payload.type === "over") {
            if (!isAllowed()) return;
            handlers.onEnterOrOver?.(pos);
          } else if (payload.type === "leave") {
            handlers.onLeave?.();
          } else if (payload.type === "drop") {
            if (!isAllowed()) {
              handlers.onLeave?.();
              return;
            }
            const paths = payload.paths ?? [];
            void handlers.onDropPaths?.(paths, pos);
          }
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {
          // Ignore if Tauri webview listener is unavailable.
        });
    } catch {
      // Guard against synchronous webview access errors.
    }
  }

  const onDragEnter = (event: DragEvent) => {
    if (!isAllowed()) return;
    if (!hasBrowserFileDrag(event.dataTransfer)) return;
    const pos: DragDropPosition = { x: event.clientX, y: event.clientY };
    const shouldPrevent = handlers.shouldPreventDefault
      ? handlers.shouldPreventDefault(pos, event)
      : true;
    if (shouldPrevent) {
      event.preventDefault();
    }
    handlers.onEnterOrOver?.(pos);
  };

  const onDragOver = (event: DragEvent) => {
    if (!isAllowed()) return;
    if (!hasBrowserFileDrag(event.dataTransfer)) return;
    const pos: DragDropPosition = { x: event.clientX, y: event.clientY };
    const shouldPrevent = handlers.shouldPreventDefault
      ? handlers.shouldPreventDefault(pos, event)
      : true;
    if (shouldPrevent) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    }
    handlers.onEnterOrOver?.(pos);
  };

  const onDragLeave = (event: DragEvent) => {
    if (event.relatedTarget && event.currentTarget instanceof Node) {
      if (event.currentTarget.contains(event.relatedTarget as Node)) return;
    }
    // Only treat window-level dragleave as leaving the viewport when there is
    // no relatedTarget (cursor exited the browser window).
    if (event.relatedTarget !== null) return;
    handlers.onLeave?.();
  };

  const onDrop = (event: DragEvent) => {
    if (!isAllowed()) return;
    if (!hasBrowserFileDrag(event.dataTransfer) || !event.dataTransfer) return;

    const pos: DragDropPosition = { x: event.clientX, y: event.clientY };
    const shouldPrevent = handlers.shouldPreventDefault
      ? handlers.shouldPreventDefault(pos, event)
      : true;

    // Never double-handle in Tauri; native drops arrive via onDragDropEvent.
    if (isTauri()) {
      if (shouldPrevent) event.preventDefault();
      return;
    }

    if (handlers.onBeforeBrowserDrop) {
      const proceed = handlers.onBeforeBrowserDrop(pos, event);
      if (proceed === false) {
        handlers.onLeave?.();
        return;
      }
    }

    if (shouldPrevent) {
      event.preventDefault();
    }

    const dataTransfer = event.dataTransfer;
    void collectBrowserDropFiles(dataTransfer).then((items) => {
      if (cancelled) return;
      if (handlers.onDropBrowserFiles) {
        void handlers.onDropBrowserFiles(items, pos);
        return;
      }
      if (items.length === 0) return;
      const stagedPaths = items.map((item) => stageBrowserFile(item.file));
      void handlers.onDropPaths?.(stagedPaths, pos);
    });
  };

  if (typeof window !== "undefined") {
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
  }

  return () => {
    cancelled = true;
    unlisten?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    }
  };
}
