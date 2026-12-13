import type { Event, UnlistenFn } from "@tauri-apps/api/event";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { isTauri } from "./is-tauri";

/**
 * Subscribes to native Tauri webview drag-drop events when running inside
 * Tauri, returning a synchronous cleanup function. In browser preview mode
 * (`!isTauri()`), returns a safe no-op cleanup without touching native
 * webview APIs.
 */
export function listenWebviewDragDrop(
  handler: (event: Event<DragDropEvent>) => void | Promise<void>,
): () => void {
  if (!isTauri()) {
    return () => {};
  }

  let unlisten: UnlistenFn | undefined;
  let cancelled = false;

  void import("@tauri-apps/api/webview")
    .then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent((event) => {
        if (cancelled) return;
        return handler(event);
      }),
    )
    .then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      // Ignore when native webview API is unavailable.
    });

  return () => {
    cancelled = true;
    unlisten?.();
  };
}
