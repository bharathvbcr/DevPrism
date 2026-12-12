import { describe, expect, it } from "vitest";
import {
  ALLOW_NATIVE_CONTEXT_MENU_ATTR,
  LOCAL_FIND_SHORTCUTS_ATTR,
  WORKSPACE_PANE_ATTR,
  getWorkspacePaneFromTarget,
  hasActiveModalOrOverlay,
  hasLocalFindShortcutScope,
  isEditableTarget,
  isEventWithinElement,
  isTargetWithinModalOrOverlay,
  shouldAllowNativeContextMenu,
  shouldHandleEditorFindShortcut,
  shouldHandleSidebarDeleteKey,
} from "@/lib/dom-event-scope";

describe("isEditableTarget", () => {
  it("recognizes inputs, textareas, contenteditable elements, and CodeMirror editors", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");

    const editableDiv = document.createElement("div");
    editableDiv.setAttribute("contenteditable", "true");
    const editableChild = document.createElement("span");
    editableDiv.appendChild(editableChild);

    const plaintextEditable = document.createElement("div");
    plaintextEditable.setAttribute("contenteditable", "plaintext-only");

    const cmEditor = document.createElement("div");
    cmEditor.className = "cm-editor";
    const cmContent = document.createElement("div");
    cmContent.className = "cm-content";
    const cmText = document.createTextNode("\\section{Intro}");
    cmContent.appendChild(cmText);
    cmEditor.appendChild(cmContent);

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(editableDiv)).toBe(true);
    expect(isEditableTarget(editableChild)).toBe(true);
    expect(isEditableTarget(plaintextEditable)).toBe(true);
    expect(isEditableTarget(cmContent)).toBe(true);
    expect(isEditableTarget(cmText)).toBe(true);
  });

  it("returns false for non-editable chrome and contenteditable=false", () => {
    const button = document.createElement("button");
    const nonEditable = document.createElement("div");
    nonEditable.setAttribute("contenteditable", "false");

    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(nonEditable)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("isEventWithinElement", () => {
  it("returns true when the event target or activeElement is inside the container", () => {
    const container = document.createElement("div");
    const child = document.createElement("button");
    const outside = document.createElement("div");
    container.appendChild(child);

    expect(isEventWithinElement({ target: child }, container, outside)).toBe(
      true,
    );
    expect(isEventWithinElement({ target: outside }, container, child)).toBe(
      true,
    );
    expect(isEventWithinElement({ target: outside }, container, outside)).toBe(
      false,
    );
    expect(isEventWithinElement({ target: child }, null, child)).toBe(false);
  });
});

describe("shouldHandleEditorFindShortcut", () => {
  it("handles Cmd/Ctrl+F outside local find shortcut scopes", () => {
    const editor = document.createElement("div");
    const event = new KeyboardEvent("keydown", {
      key: "f",
      metaKey: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: editor });

    expect(hasLocalFindShortcutScope(editor, editor)).toBe(false);
    expect(shouldHandleEditorFindShortcut(event, editor)).toBe(true);
  });

  it("ignores already-prevented events or events inside LOCAL_FIND_SHORTCUTS_ATTR", () => {
    const pdfRoot = document.createElement("div");
    pdfRoot.setAttribute(LOCAL_FIND_SHORTCUTS_ATTR, "true");
    const pdfScroll = document.createElement("div");
    pdfRoot.appendChild(pdfScroll);

    const pdfEvent = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      cancelable: true,
    });
    Object.defineProperty(pdfEvent, "target", { value: pdfScroll });

    expect(hasLocalFindShortcutScope(pdfScroll, null)).toBe(true);
    expect(shouldHandleEditorFindShortcut(pdfEvent, pdfScroll)).toBe(false);

    const preventedEvent = new KeyboardEvent("keydown", {
      key: "f",
      metaKey: true,
      cancelable: true,
    });
    preventedEvent.preventDefault();
    expect(shouldHandleEditorFindShortcut(preventedEvent, null)).toBe(false);
  });

  it("ignores Shift+Cmd+F and Alt+Cmd+F", () => {
    const shiftEvent = new KeyboardEvent("keydown", {
      key: "F",
      metaKey: true,
      shiftKey: true,
    });
    const altEvent = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      altKey: true,
    });

    expect(shouldHandleEditorFindShortcut(shiftEvent, null)).toBe(false);
    expect(shouldHandleEditorFindShortcut(altEvent, null)).toBe(false);
  });
});

describe("shouldHandleSidebarDeleteKey", () => {
  it("triggers only when Delete or Backspace is pressed on a non-editable element inside sidebarFilesRef", () => {
    const sidebarFiles = document.createElement("div");
    const fileRow = document.createElement("button");
    const renameInput = document.createElement("input");
    const outsideButton = document.createElement("button");
    sidebarFiles.append(fileRow, renameInput);

    const deleteEvent = new KeyboardEvent("keydown", { key: "Delete" });
    const backspaceEvent = new KeyboardEvent("keydown", { key: "Backspace" });
    const metaBackspace = new KeyboardEvent("keydown", {
      key: "Backspace",
      metaKey: true,
    });

    expect(
      shouldHandleSidebarDeleteKey(deleteEvent, sidebarFiles, fileRow),
    ).toBe(true);
    expect(
      shouldHandleSidebarDeleteKey(backspaceEvent, sidebarFiles, fileRow),
    ).toBe(true);
    expect(
      shouldHandleSidebarDeleteKey(backspaceEvent, sidebarFiles, renameInput),
    ).toBe(false);
    expect(
      shouldHandleSidebarDeleteKey(deleteEvent, sidebarFiles, outsideButton),
    ).toBe(false);
    expect(
      shouldHandleSidebarDeleteKey(metaBackspace, sidebarFiles, fileRow),
    ).toBe(false);
  });
});

describe("shouldAllowNativeContextMenu", () => {
  it("allows native context menu on editable targets and non-empty text selections", () => {
    const input = document.createElement("input");
    const chrome = document.createElement("div");

    const emptySelection = {
      isCollapsed: true,
      toString: () => "",
    } as unknown as Selection;

    const activeSelection = {
      isCollapsed: false,
      toString: () => "selected text",
    } as unknown as Selection;

    expect(
      shouldAllowNativeContextMenu({ target: input }, emptySelection),
    ).toBe(true);
    expect(
      shouldAllowNativeContextMenu({ target: chrome }, activeSelection),
    ).toBe(true);
    expect(
      shouldAllowNativeContextMenu({ target: chrome }, emptySelection),
    ).toBe(false);
  });

  it("allows native context menu inside data-allow-native-contextmenu opt-in containers", () => {
    const emptySelection = {
      isCollapsed: true,
      toString: () => "",
    } as unknown as Selection;

    const optInContainer = document.createElement("div");
    optInContainer.setAttribute(ALLOW_NATIVE_CONTEXT_MENU_ATTR, "");
    const nestedChild = document.createElement("span");
    optInContainer.appendChild(nestedChild);

    const optOutContainer = document.createElement("div");
    optOutContainer.setAttribute(ALLOW_NATIVE_CONTEXT_MENU_ATTR, "false");
    const optOutChild = document.createElement("span");
    optOutContainer.appendChild(optOutChild);

    expect(
      shouldAllowNativeContextMenu({ target: optInContainer }, emptySelection),
    ).toBe(true);
    expect(
      shouldAllowNativeContextMenu({ target: nestedChild }, emptySelection),
    ).toBe(true);
    expect(
      shouldAllowNativeContextMenu({ target: optOutChild }, emptySelection),
    ).toBe(false);
  });
});

describe("getWorkspacePaneFromTarget", () => {
  it("resolves valid workspace pane ids and ignores invalid or missing ones", () => {
    const editorPane = document.createElement("div");
    editorPane.setAttribute(WORKSPACE_PANE_ATTR, "editor");
    const editorButton = document.createElement("button");
    editorPane.appendChild(editorButton);

    const unknownPane = document.createElement("div");
    unknownPane.setAttribute(WORKSPACE_PANE_ATTR, "unknown");
    const unknownChild = document.createElement("span");
    unknownPane.appendChild(unknownChild);

    expect(getWorkspacePaneFromTarget(editorButton)).toBe("editor");
    expect(getWorkspacePaneFromTarget(unknownChild)).toBeNull();
    expect(getWorkspacePaneFromTarget(document.body)).toBeNull();
    expect(getWorkspacePaneFromTarget(null)).toBeNull();
  });
});

describe("hasActiveModalOrOverlay", () => {
  it("detects active dialogs and popovers while ignoring closed overlays and tooltips", () => {
    const root = document.createElement("div");
    expect(hasActiveModalOrOverlay(root)).toBe(false);

    // Tooltip should NOT suspend shortcuts
    const tooltip = document.createElement("div");
    tooltip.setAttribute("role", "tooltip");
    tooltip.setAttribute("data-slot", "tooltip-content");
    tooltip.setAttribute("data-state", "open");
    root.appendChild(tooltip);
    expect(hasActiveModalOrOverlay(root)).toBe(false);

    // Closed dialog should NOT suspend shortcuts
    const closedDialog = document.createElement("div");
    closedDialog.setAttribute("role", "dialog");
    closedDialog.setAttribute("data-state", "closed");
    root.appendChild(closedDialog);
    expect(hasActiveModalOrOverlay(root)).toBe(false);

    // Open popover SHOULD suspend shortcuts
    const openPopover = document.createElement("div");
    openPopover.setAttribute("data-slot", "popover-content");
    openPopover.setAttribute("data-state", "open");
    const popoverBtn = document.createElement("button");
    openPopover.appendChild(popoverBtn);
    root.appendChild(openPopover);
    expect(hasActiveModalOrOverlay(root)).toBe(true);
    expect(isTargetWithinModalOrOverlay(popoverBtn)).toBe(true);

    // Open dialog SHOULD suspend shortcuts
    openPopover.remove();
    const openDialog = document.createElement("div");
    openDialog.setAttribute("role", "dialog");
    openDialog.setAttribute("aria-modal", "true");
    root.appendChild(openDialog);
    expect(hasActiveModalOrOverlay(root)).toBe(true);
  });
});
