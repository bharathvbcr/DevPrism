export const LOCAL_FIND_SHORTCUTS_ATTR = "data-local-find-shortcuts";
export const ALLOW_NATIVE_CONTEXT_MENU_ATTR = "data-allow-native-contextmenu";
export const WORKSPACE_PANE_ATTR = "data-workspace-pane";

export type WorkspacePaneId = "sidebar" | "editor" | "assistant" | "preview";
export type DocumentPaneId = "editor" | "preview";

const WORKSPACE_PANE_IDS = new Set<WorkspacePaneId>([
  "sidebar",
  "editor",
  "assistant",
  "preview",
]);

const EDITABLE_ELEMENT_SELECTOR = "input, textarea, .cm-editor";

const ACTIVE_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-slot="dialog-content"][data-state="open"]',
  '[data-slot="popover-content"][data-state="open"]',
  '[data-slot="dropdown-menu-content"][data-state="open"]',
  '[data-slot="context-menu-content"][data-state="open"]',
  '[data-slot="select-content"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
].join(", ");

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

export function isWorkspacePaneId(
  value: string | null,
): value is WorkspacePaneId {
  return value !== null && WORKSPACE_PANE_IDS.has(value as WorkspacePaneId);
}

export function getWorkspacePaneFromTarget(
  target: EventTarget | null,
): WorkspacePaneId | null {
  const element = toElement(target);
  if (!element) return null;
  const paneEl = element.closest(`[${WORKSPACE_PANE_ATTR}]`);
  if (!paneEl) return null;
  const value = paneEl.getAttribute(WORKSPACE_PANE_ATTR);
  return isWorkspacePaneId(value) ? value : null;
}

function isOverlayElementActive(el: Element): boolean {
  if (el.getAttribute("data-state") === "closed") return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.hasAttribute("hidden")) return false;
  return true;
}

export function hasActiveModalOrOverlay(
  root: ParentNode | null = typeof document !== "undefined" ? document : null,
): boolean {
  if (!root) return false;
  const candidates = root.querySelectorAll(ACTIVE_OVERLAY_SELECTOR);
  for (const el of candidates) {
    if (isOverlayElementActive(el)) {
      return true;
    }
  }
  return false;
}

export function isTargetWithinModalOrOverlay(
  target: EventTarget | null,
): boolean {
  const element = toElement(target);
  if (!element) return false;
  const overlay = element.closest(ACTIVE_OVERLAY_SELECTOR);
  return overlay !== null && isOverlayElementActive(overlay);
}

export function isEditableTarget(target: EventTarget | null): boolean {
  const element = toElement(target);
  if (!element) return false;

  if (element.closest(EDITABLE_ELEMENT_SELECTOR)) {
    return true;
  }

  if ((element as HTMLElement).isContentEditable) {
    return true;
  }

  const contentEditableAncestor = element.closest("[contenteditable]");
  if (contentEditableAncestor) {
    const value = contentEditableAncestor
      .getAttribute("contenteditable")
      ?.toLowerCase();
    return value === "" || value === "true" || value === "plaintext-only";
  }

  return false;
}

export function isEventWithinElement(
  event: Pick<Event, "target">,
  container: Element | null,
  activeElement?: Element | null,
): boolean {
  if (!container) return false;

  if (event.target instanceof Node && container.contains(event.target)) {
    return true;
  }

  const active =
    activeElement !== undefined
      ? activeElement
      : typeof document !== "undefined"
        ? document.activeElement
        : null;

  return active instanceof Node && container.contains(active);
}

export function hasLocalFindShortcutScope(
  target: EventTarget | null,
  activeElement?: Element | null,
): boolean {
  const targetElement = toElement(target);
  if (targetElement?.closest(`[${LOCAL_FIND_SHORTCUTS_ATTR}]`)) {
    return true;
  }

  const active =
    activeElement !== undefined
      ? activeElement
      : typeof document !== "undefined"
        ? document.activeElement
        : null;

  return Boolean(active?.closest(`[${LOCAL_FIND_SHORTCUTS_ATTR}]`));
}

export function shouldHandleEditorFindShortcut(
  event: Pick<
    KeyboardEvent,
    | "altKey"
    | "ctrlKey"
    | "defaultPrevented"
    | "key"
    | "metaKey"
    | "shiftKey"
    | "target"
  >,
  activeElement?: Element | null,
): boolean {
  if (
    event.defaultPrevented ||
    !(event.metaKey || event.ctrlKey) ||
    event.altKey ||
    event.shiftKey ||
    event.key.toLowerCase() !== "f"
  ) {
    return false;
  }

  return !hasLocalFindShortcutScope(event.target, activeElement);
}

export function shouldHandleSidebarDeleteKey(
  event: Pick<
    KeyboardEvent,
    "altKey" | "ctrlKey" | "defaultPrevented" | "key" | "metaKey"
  >,
  sidebarFilesElement: Element | null,
  activeElement?: Element | null,
): boolean {
  if (event.defaultPrevented) return false;
  if (event.key !== "Delete" && event.key !== "Backspace") return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;

  const active =
    activeElement !== undefined
      ? activeElement
      : typeof document !== "undefined"
        ? document.activeElement
        : null;

  if (
    !sidebarFilesElement ||
    !(active instanceof Node) ||
    !sidebarFilesElement.contains(active)
  ) {
    return false;
  }

  return !isEditableTarget(active);
}

export function shouldAllowNativeContextMenu(
  event: Pick<MouseEvent, "target">,
  selection?: Selection | null,
): boolean {
  if (isEditableTarget(event.target)) {
    return true;
  }

  const element = toElement(event.target);
  const optInAncestor = element?.closest(`[${ALLOW_NATIVE_CONTEXT_MENU_ATTR}]`);
  if (optInAncestor) {
    const value = optInAncestor
      .getAttribute(ALLOW_NATIVE_CONTEXT_MENU_ATTR)
      ?.toLowerCase();
    if (value !== "false") {
      return true;
    }
  }

  const currentSelection =
    selection !== undefined
      ? selection
      : typeof window !== "undefined"
        ? window.getSelection()
        : null;

  return Boolean(
    currentSelection &&
      !currentSelection.isCollapsed &&
      currentSelection.toString().length > 0,
  );
}
