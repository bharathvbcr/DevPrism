import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockUnlisten = vi.fn();
const mockOnDragDropEvent = vi.fn();
const mockGetCurrentWebview = vi.fn(() => ({
  onDragDropEvent: mockOnDragDropEvent,
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => mockGetCurrentWebview(),
}));

import { listenWebviewDragDrop } from "@/lib/runtime/webview-drag-drop";

describe("listenWebviewDragDrop", () => {
  const originalTauriInternals = (
    window as Window & { __TAURI_INTERNALS__?: unknown }
  ).__TAURI_INTERNALS__;
  const originalTauri = (window as Window & { __TAURI__?: unknown }).__TAURI__;

  beforeEach(() => {
    vi.clearAllMocks();
    mockOnDragDropEvent.mockResolvedValue(mockUnlisten);
  });

  afterEach(() => {
    if (originalTauriInternals === undefined) {
      delete (window as Window & { __TAURI_INTERNALS__?: unknown })
        .__TAURI_INTERNALS__;
    } else {
      (
        window as Window & { __TAURI_INTERNALS__?: unknown }
      ).__TAURI_INTERNALS__ = originalTauriInternals;
    }
    if (originalTauri === undefined) {
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
    } else {
      (window as Window & { __TAURI__?: unknown }).__TAURI__ = originalTauri;
    }
  });

  it("returns a no-op cleanup without calling getCurrentWebview in browser mode", async () => {
    delete (window as Window & { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__;

    const cleanup = listenWebviewDragDrop(vi.fn());
    await Promise.resolve();
    cleanup();

    expect(mockGetCurrentWebview).not.toHaveBeenCalled();
    expect(mockOnDragDropEvent).not.toHaveBeenCalled();
  });

  it("subscribes and cleans up when running inside Tauri", async () => {
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ =
      {};

    const handler = vi.fn();
    const cleanup = listenWebviewDragDrop(handler);

    await vi.waitFor(() => {
      expect(mockOnDragDropEvent).toHaveBeenCalledTimes(1);
    });

    const registeredCallback = mockOnDragDropEvent.mock.calls[0]?.[0];
    registeredCallback({ payload: { type: "enter" } });
    expect(handler).toHaveBeenCalledTimes(1);

    cleanup();
    expect(mockUnlisten).toHaveBeenCalledTimes(1);
  });

  it("unlistens immediately if cleaned up before registration resolves", async () => {
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ =
      {};

    let resolveRegister!: (fn: () => void) => void;
    mockOnDragDropEvent.mockReturnValue(
      new Promise<() => void>((resolve) => {
        resolveRegister = resolve;
      }),
    );

    const cleanup = listenWebviewDragDrop(vi.fn());
    await vi.waitFor(() => {
      expect(mockOnDragDropEvent).toHaveBeenCalledTimes(1);
    });

    cleanup();
    resolveRegister(mockUnlisten);

    await vi.waitFor(() => {
      expect(mockUnlisten).toHaveBeenCalledTimes(1);
    });
  });
});
