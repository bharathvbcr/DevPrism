import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  WorkspaceFocusProvider,
  useScopedShortcut,
  useWorkspaceFocus,
  type WorkspacePaneId,
} from "@/components/workspace/workspace-focus-context";
import {
  shouldHandleAppZoomShortcut,
  LOCAL_ZOOM_SHORTCUTS_ATTR,
} from "@/lib/app-zoom";

function PaneHarness({
  onEditorFind,
  onPreviewFind,
  onPreviewEscape,
  onSidebarDelete,
  editorEnabled = true,
  previewEnabled = true,
  previewSearchOpen = false,
  sidebarEnabled = true,
  onRenderPane,
  onManagerReady,
}: {
  onEditorFind: () => void;
  onPreviewFind: () => void;
  onPreviewEscape: () => void;
  onSidebarDelete: () => void;
  editorEnabled?: boolean;
  previewEnabled?: boolean;
  previewSearchOpen?: boolean;
  sidebarEnabled?: boolean;
  onRenderPane?: (pane: WorkspacePaneId) => void;
  onManagerReady?: (manager: ReturnType<typeof useWorkspaceFocus>) => void;
}) {
  const manager = useWorkspaceFocus();
  onManagerReady?.(manager);

  return (
    <div data-testid="neutral-chrome">
      <SidebarPane
        enabled={sidebarEnabled}
        onDelete={onSidebarDelete}
        onRender={() => onRenderPane?.("sidebar")}
      />
      <EditorPane
        enabled={editorEnabled}
        onFind={onEditorFind}
        onRender={() => onRenderPane?.("editor")}
      />
      <AssistantPane onRender={() => onRenderPane?.("assistant")} />
      <PreviewPane
        enabled={previewEnabled}
        searchOpen={previewSearchOpen}
        onFind={onPreviewFind}
        onEscape={onPreviewEscape}
        onRender={() => onRenderPane?.("preview")}
      />
    </div>
  );
}

function SidebarPane({
  enabled,
  onDelete,
  onRender,
}: {
  enabled: boolean;
  onDelete: () => void;
  onRender: () => void;
}) {
  onRender();
  useScopedShortcut({
    scope: "sidebar",
    enabled,
    allowEditable: false,
    allowDocumentFallback: false,
    match: (e) =>
      (e.key === "Delete" || e.key === "Backspace") &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey,
    handler: (e) => {
      e.preventDefault();
      onDelete();
    },
  });

  return (
    <div data-workspace-pane="sidebar">
      <button type="button" data-testid="sidebar-file-row">
        main.tex
      </button>
      <input aria-label="Rename file" data-testid="sidebar-rename-input" />
    </div>
  );
}

function EditorPane({
  enabled,
  onFind,
  onRender,
}: {
  enabled: boolean;
  onFind: () => void;
  onRender: () => void;
}) {
  onRender();
  useScopedShortcut({
    scope: "editor",
    enabled,
    allowEditable: true,
    allowDocumentFallback: true,
    match: (e) =>
      (e.metaKey || e.ctrlKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === "f",
    handler: (e) => {
      e.preventDefault();
      onFind();
    },
  });

  return (
    <div data-workspace-pane="editor">
      <button type="button" data-testid="editor-tab">
        main.tex
      </button>
      <div className="cm-editor" data-testid="cm-editor">
        <div
          className="cm-content"
          contentEditable
          suppressContentEditableWarning
          data-testid="cm-content"
        >
          Hello LaTeX
        </div>
      </div>
    </div>
  );
}

function AssistantPane({ onRender }: { onRender: () => void }) {
  onRender();
  return (
    <div data-workspace-pane="assistant">
      <textarea aria-label="Assistant prompt" data-testid="assistant-input" />
    </div>
  );
}

function PreviewPane({
  enabled,
  searchOpen,
  onFind,
  onEscape,
  onRender,
}: {
  enabled: boolean;
  searchOpen: boolean;
  onFind: () => void;
  onEscape: () => void;
  onRender: () => void;
}) {
  onRender();
  const rootRef = useRef<HTMLDivElement>(null);

  useScopedShortcut({
    scope: "preview",
    enabled,
    allowEditable: true,
    allowDocumentFallback: true,
    containerRef: rootRef,
    match: (e) =>
      (e.metaKey || e.ctrlKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === "f",
    handler: (e) => {
      e.preventDefault();
      onFind();
    },
  });

  useScopedShortcut({
    scope: "preview",
    enabled: enabled && searchOpen,
    allowEditable: true,
    allowDocumentFallback: false,
    containerRef: rootRef,
    match: (e) => e.key === "Escape",
    handler: () => {
      onEscape();
    },
  });

  return (
    <div data-workspace-pane="preview">
      <div
        ref={rootRef}
        data-local-zoom-shortcuts="true"
        tabIndex={-1}
        data-testid="preview-scroll"
      >
        <div data-testid="preview-canvas">Rendered PDF Page</div>
      </div>
    </div>
  );
}

describe("WorkspaceFocusProvider and useScopedShortcut", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("tracks active pane transitions across all four panes without triggering React re-renders", () => {
    const renderCounts: Record<WorkspacePaneId, number> = {
      sidebar: 0,
      editor: 0,
      assistant: 0,
      preview: 0,
    };
    let manager: ReturnType<typeof useWorkspaceFocus> | null = null;

    render(
      <WorkspaceFocusProvider>
        <PaneHarness
          onEditorFind={vi.fn()}
          onPreviewFind={vi.fn()}
          onPreviewEscape={vi.fn()}
          onSidebarDelete={vi.fn()}
          onRenderPane={(pane) => {
            renderCounts[pane] += 1;
          }}
          onManagerReady={(m) => {
            manager = m;
          }}
        />
      </WorkspaceFocusProvider>,
    );

    expect(renderCounts).toEqual({
      sidebar: 1,
      editor: 1,
      assistant: 1,
      preview: 1,
    });

    const transitions: Array<WorkspacePaneId | null> = [];
    const unsubscribe = manager!.subscribe((pane) => transitions.push(pane));

    // Focus sidebar -> editor -> assistant -> preview (via pointerdown on non-focusable canvas)
    fireEvent.focusIn(screen.getByTestId("sidebar-file-row"));
    expect(manager!.getActivePane()).toBe("sidebar");

    fireEvent.focusIn(screen.getByTestId("editor-tab"));
    expect(manager!.getActivePane()).toBe("editor");
    expect(manager!.getLastDocumentPane()).toBe("editor");

    fireEvent.focusIn(screen.getByTestId("assistant-input"));
    expect(manager!.getActivePane()).toBe("assistant");
    expect(manager!.getLastDocumentPane()).toBe("editor");

    fireEvent.pointerDown(screen.getByTestId("preview-canvas"));
    expect(manager!.getActivePane()).toBe("preview");
    expect(manager!.getLastDocumentPane()).toBe("preview");

    // Clicking neutral chrome clears activePane but preserves lastDocumentPane
    fireEvent.pointerDown(screen.getByTestId("neutral-chrome"));
    expect(manager!.getActivePane()).toBeNull();
    expect(manager!.getLastDocumentPane()).toBe("preview");

    unsubscribe();

    expect(transitions).toEqual([
      "sidebar",
      "editor",
      "assistant",
      "preview",
      null,
    ]);

    // Zero extra React re-renders occurred during all focus/pointer transitions
    expect(renderCounts).toEqual({
      sidebar: 1,
      editor: 1,
      assistant: 1,
      preview: 1,
    });
  });

  it("routes Cmd/Ctrl+F exclusively to active editor or preview and falls back cleanly on document.body", () => {
    const onEditorFind = vi.fn();
    const onPreviewFind = vi.fn();

    render(
      <WorkspaceFocusProvider>
        <PaneHarness
          onEditorFind={onEditorFind}
          onPreviewFind={onPreviewFind}
          onPreviewEscape={vi.fn()}
          onSidebarDelete={vi.fn()}
        />
      </WorkspaceFocusProvider>,
    );

    // 1. Fresh load with focus on document.body -> deterministic fallback to editor first
    fireEvent.keyDown(document.body, { key: "f", metaKey: true });
    expect(onEditorFind).toHaveBeenCalledTimes(1);
    expect(onPreviewFind).toHaveBeenCalledTimes(0);

    // 2. Pointer interaction on non-focusable PDF canvas -> routes Cmd+F to preview
    fireEvent.pointerDown(screen.getByTestId("preview-canvas"));
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
    expect(onPreviewFind).toHaveBeenCalledTimes(1);
    expect(onEditorFind).toHaveBeenCalledTimes(1);

    // 3. Neutral region click (focus on body) -> falls back to last active document pane (preview)
    fireEvent.pointerDown(screen.getByTestId("neutral-chrome"));
    fireEvent.keyDown(document.body, { key: "f", metaKey: true });
    expect(onPreviewFind).toHaveBeenCalledTimes(2);
    expect(onEditorFind).toHaveBeenCalledTimes(1);

    // 4. Focus editor -> routes Cmd+F to editor
    const editorTab = screen.getByTestId("editor-tab");
    editorTab.focus();
    fireEvent.keyDown(editorTab, { key: "f", metaKey: true });
    expect(onEditorFind).toHaveBeenCalledTimes(2);
    expect(onPreviewFind).toHaveBeenCalledTimes(2);
  });

  it("falls back to visible preview when editor is disabled and focus is on document.body", () => {
    const onEditorFind = vi.fn();
    const onPreviewFind = vi.fn();

    render(
      <WorkspaceFocusProvider>
        <PaneHarness
          editorEnabled={false}
          onEditorFind={onEditorFind}
          onPreviewFind={onPreviewFind}
          onPreviewEscape={vi.fn()}
          onSidebarDelete={vi.fn()}
        />
      </WorkspaceFocusProvider>,
    );

    fireEvent.keyDown(document.body, { key: "f", metaKey: true });
    expect(onEditorFind).not.toHaveBeenCalled();
    expect(onPreviewFind).toHaveBeenCalledTimes(1);
  });

  it("triggers sidebar Delete/Backspace only when active scope is sidebar and target is non-editable", () => {
    const onSidebarDelete = vi.fn();

    render(
      <WorkspaceFocusProvider>
        <PaneHarness
          onEditorFind={vi.fn()}
          onPreviewFind={vi.fn()}
          onPreviewEscape={vi.fn()}
          onSidebarDelete={onSidebarDelete}
        />
      </WorkspaceFocusProvider>,
    );

    // Pressing Delete on document.body -> ignored
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(onSidebarDelete).not.toHaveBeenCalled();

    // Pressing Backspace in preview -> ignored
    const previewScroll = screen.getByTestId("preview-scroll");
    previewScroll.focus();
    fireEvent.keyDown(previewScroll, { key: "Backspace" });
    expect(onSidebarDelete).not.toHaveBeenCalled();

    // Pressing Delete in editor -> ignored
    const editorTab = screen.getByTestId("editor-tab");
    editorTab.focus();
    fireEvent.keyDown(editorTab, { key: "Delete" });
    expect(onSidebarDelete).not.toHaveBeenCalled();

    // Pressing Backspace inside editable rename input in sidebar -> ignored
    const renameInput = screen.getByTestId("sidebar-rename-input");
    renameInput.focus();
    fireEvent.keyDown(renameInput, { key: "Backspace" });
    expect(onSidebarDelete).not.toHaveBeenCalled();

    // Pressing Delete / Backspace on non-editable file row in sidebar -> triggers delete
    const fileRow = screen.getByTestId("sidebar-file-row");
    fileRow.focus();
    fireEvent.keyDown(fileRow, { key: "Delete" });
    fireEvent.keyDown(fileRow, { key: "Backspace" });
    expect(onSidebarDelete).toHaveBeenCalledTimes(2);
  });

  it("suspends sidebar and preview shortcuts while a Radix dialog, popover, or command palette is open", () => {
    const onSidebarDelete = vi.fn();
    const onPreviewFind = vi.fn();
    const onPreviewEscape = vi.fn();

    function OverlayHarness() {
      const [overlay, setOverlay] = useState<"none" | "dialog" | "popover">(
        "none",
      );
      return (
        <WorkspaceFocusProvider>
          <button
            type="button"
            data-testid="open-dialog"
            onClick={() => setOverlay("dialog")}
          >
            Open Dialog
          </button>
          <button
            type="button"
            data-testid="open-popover"
            onClick={() => setOverlay("popover")}
          >
            Open Popover
          </button>
          <button
            type="button"
            data-testid="close-overlay"
            onClick={() => setOverlay("none")}
          >
            Close
          </button>
          <PaneHarness
            previewSearchOpen
            onEditorFind={vi.fn()}
            onPreviewFind={onPreviewFind}
            onPreviewEscape={onPreviewEscape}
            onSidebarDelete={onSidebarDelete}
          />
          {overlay === "dialog" && (
            <div
              role="dialog"
              aria-modal="true"
              data-slot="dialog-content"
              data-state="open"
              data-testid="active-dialog"
            >
              <button type="button" data-testid="dialog-btn">
                Inside Dialog
              </button>
            </div>
          )}
          {overlay === "popover" && (
            <div
              data-slot="popover-content"
              data-state="open"
              data-testid="active-popover"
            >
              <button type="button" data-testid="popover-btn">
                Inside Popover
              </button>
            </div>
          )}
        </WorkspaceFocusProvider>
      );
    }

    render(<OverlayHarness />);

    // Focus sidebar row first
    const fileRow = screen.getByTestId("sidebar-file-row");
    fileRow.focus();

    // Open dialog (same role/attributes as Radix Dialog & CommandPalette)
    fireEvent.click(screen.getByTestId("open-dialog"));
    const dialogBtn = screen.getByTestId("dialog-btn");
    dialogBtn.focus();

    fireEvent.keyDown(dialogBtn, { key: "Delete" });
    fireEvent.keyDown(dialogBtn, { key: "f", metaKey: true });
    fireEvent.keyDown(dialogBtn, { key: "Escape" });

    expect(onSidebarDelete).not.toHaveBeenCalled();
    expect(onPreviewFind).not.toHaveBeenCalled();
    expect(onPreviewEscape).not.toHaveBeenCalled();

    // Open popover -> also suspends shortcuts
    fireEvent.click(screen.getByTestId("open-popover"));
    const popoverBtn = screen.getByTestId("popover-btn");
    popoverBtn.focus();
    fireEvent.keyDown(popoverBtn, { key: "Delete" });
    fireEvent.keyDown(popoverBtn, { key: "f", ctrlKey: true });
    expect(onSidebarDelete).not.toHaveBeenCalled();
    expect(onPreviewFind).not.toHaveBeenCalled();

    // Close overlay -> focus returns to preview -> shortcuts resume
    fireEvent.click(screen.getByTestId("close-overlay"));
    const previewScroll = screen.getByTestId("preview-scroll");
    previewScroll.focus();
    fireEvent.keyDown(previewScroll, { key: "f", metaKey: true });
    fireEvent.keyDown(previewScroll, { key: "Escape" });
    expect(onPreviewFind).toHaveBeenCalledTimes(1);
    expect(onPreviewEscape).toHaveBeenCalledTimes(1);
  });

  it("respects event.defaultPrevented so CodeMirror Mod-f keymap takes precedence", () => {
    const onEditorFind = vi.fn();

    render(
      <WorkspaceFocusProvider>
        <PaneHarness
          onEditorFind={onEditorFind}
          onPreviewFind={vi.fn()}
          onPreviewEscape={vi.fn()}
          onSidebarDelete={vi.fn()}
        />
      </WorkspaceFocusProvider>,
    );

    const cmContent = screen.getByTestId("cm-content");
    cmContent.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
      }
    });

    cmContent.focus();
    fireEvent.keyDown(cmContent, { key: "f", metaKey: true });

    expect(onEditorFind).not.toHaveBeenCalled();
  });

  it("prevents inactive keep-alive preview instances from handling preview shortcuts", () => {
    const inactiveFind = vi.fn();
    const activeFind = vi.fn();

    function KeepAlivePreviewPair() {
      useScopedShortcut({
        scope: "preview",
        enabled: false,
        allowEditable: true,
        allowDocumentFallback: true,
        match: (e) => (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f",
        handler: (e) => {
          e.preventDefault();
          inactiveFind();
        },
      });
      useScopedShortcut({
        scope: "preview",
        enabled: true,
        allowEditable: true,
        allowDocumentFallback: true,
        match: (e) => (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f",
        handler: (e) => {
          e.preventDefault();
          activeFind();
        },
      });
      return (
        <div data-workspace-pane="preview">
          <div data-testid="active-pdf-page">Active PDF</div>
        </div>
      );
    }

    render(
      <WorkspaceFocusProvider>
        <KeepAlivePreviewPair />
      </WorkspaceFocusProvider>,
    );

    fireEvent.pointerDown(screen.getByTestId("active-pdf-page"));
    fireEvent.keyDown(document.body, { key: "f", metaKey: true });

    expect(inactiveFind).not.toHaveBeenCalled();
    expect(activeFind).toHaveBeenCalledTimes(1);
  });

  it("interoperates cleanly with LOCAL_ZOOM_SHORTCUTS_ATTR on the preview pane", () => {
    render(
      <WorkspaceFocusProvider>
        <PaneHarness
          onEditorFind={vi.fn()}
          onPreviewFind={vi.fn()}
          onPreviewEscape={vi.fn()}
          onSidebarDelete={vi.fn()}
        />
      </WorkspaceFocusProvider>,
    );

    const previewCanvas = screen.getByTestId("preview-canvas");
    const editorTab = screen.getByTestId("editor-tab");

    expect(
      previewCanvas.closest(`[${LOCAL_ZOOM_SHORTCUTS_ATTR}]`),
    ).not.toBeNull();
    expect(shouldHandleAppZoomShortcut(previewCanvas)).toBe(false);
    expect(shouldHandleAppZoomShortcut(editorTab)).toBe(true);
  });
});
