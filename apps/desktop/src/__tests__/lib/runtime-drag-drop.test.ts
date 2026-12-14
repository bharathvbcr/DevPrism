import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  isStagedBrowserFilePath,
  stagedBrowserFileName,
} from "@/lib/browser-project/attachment-staging";
import { subscribeFileDragDrop } from "@/lib/runtime/drag-drop";
import { isTauri } from "@/lib/runtime/is-tauri";

function makeDragEvent(
  type: string,
  options: {
    types?: string[];
    files?: File[];
    clientX?: number;
    clientY?: number;
    relatedTarget?: EventTarget | null;
  } = {},
): DragEvent {
  const event = new Event(type, {
    bubbles: true,
    cancelable: true,
  }) as DragEvent;
  const files = options.files ?? [];
  const dataTransfer = {
    types: options.types ?? (files.length > 0 ? ["Files"] : []),
    files,
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })),
    dropEffect: "none",
  };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  Object.defineProperty(event, "clientX", { value: options.clientX ?? 0 });
  Object.defineProperty(event, "clientY", { value: options.clientY ?? 0 });
  Object.defineProperty(event, "relatedTarget", {
    value: options.relatedTarget ?? null,
  });
  return event;
}

describe("subscribeFileDragDrop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
  });

  afterEach(() => {
    vi.mocked(isTauri).mockReturnValue(true);
  });

  it("handles HTML5 file dragover and drop in browser preview without calling getCurrentWebview", async () => {
    const onEnterOrOver = vi.fn();
    const onDropPaths = vi.fn();

    const cleanup = subscribeFileDragDrop({
      onEnterOrOver,
      onDropPaths,
    });

    expect(getCurrentWebview).not.toHaveBeenCalled();

    const file = new File(["hello"], "diagram.png", { type: "image/png" });
    const dragOver = makeDragEvent("dragover", {
      files: [file],
      clientX: 120,
      clientY: 240,
    });
    window.dispatchEvent(dragOver);

    expect(dragOver.defaultPrevented).toBe(true);
    expect(onEnterOrOver).toHaveBeenCalledWith({ x: 120, y: 240 });

    const drop = makeDragEvent("drop", {
      files: [file],
      clientX: 120,
      clientY: 240,
    });
    window.dispatchEvent(drop);

    await vi.waitFor(() => {
      expect(onDropPaths).toHaveBeenCalledTimes(1);
    });
    const [paths, pos] = onDropPaths.mock.calls[0] as [
      string[],
      { x: number; y: number },
    ];
    expect(paths).toHaveLength(1);
    expect(isStagedBrowserFilePath(paths[0]!)).toBe(true);
    expect(stagedBrowserFileName(paths[0]!)).toBe("diagram.png");
    expect(pos).toEqual({ x: 120, y: 240 });

    cleanup();
  });

  it("ignores non-file drags (e.g., CodeMirror text drag-and-drop)", () => {
    const onEnterOrOver = vi.fn();
    const onDropPaths = vi.fn();

    const cleanup = subscribeFileDragDrop({
      onEnterOrOver,
      onDropPaths,
    });

    const textDrag = makeDragEvent("dragover", {
      types: ["text/plain"],
      clientX: 50,
      clientY: 60,
    });
    window.dispatchEvent(textDrag);

    expect(textDrag.defaultPrevented).toBe(false);
    expect(onEnterOrOver).not.toHaveBeenCalled();

    cleanup();
  });

  it("does not double-handle HTML5 drop events when running inside Tauri", async () => {
    vi.mocked(isTauri).mockReturnValue(true);

    let nativeHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(getCurrentWebview).mockReturnValue({
      onDragDropEvent: vi.fn(async (cb) => {
        nativeHandler = cb;
        return vi.fn();
      }),
      setZoom: vi.fn(),
    } as never);

    const onDropPaths = vi.fn();
    const cleanup = subscribeFileDragDrop({
      onDropPaths,
    });

    expect(getCurrentWebview).toHaveBeenCalledTimes(1);

    const file = new File(["hello"], "paper.pdf", { type: "application/pdf" });
    window.dispatchEvent(makeDragEvent("drop", { files: [file] }));

    // Flush microtasks — HTML5 drop must be ignored in Tauri.
    await Promise.resolve();
    expect(onDropPaths).not.toHaveBeenCalled();

    // Native Tauri drop delivers the OS path.
    const dispatchNative = nativeHandler as
      | ((event: { payload: unknown }) => void)
      | undefined;
    dispatchNative?.({
      payload: {
        type: "drop",
        paths: ["/Users/me/paper.pdf"],
        position: { x: 200, y: 400 },
      },
    });
    expect(onDropPaths).toHaveBeenCalledTimes(1);
    expect(onDropPaths).toHaveBeenCalledWith(["/Users/me/paper.pdf"], {
      x: 200 / (window.devicePixelRatio || 1),
      y: 400 / (window.devicePixelRatio || 1),
    });

    cleanup();
  });
});
