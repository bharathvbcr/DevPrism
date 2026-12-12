export const LOCAL_FIND_SHORTCUTS_ATTR = "data-local-find-shortcuts";

const EDITABLE_ELEMENT_SELECTOR = "input, textarea, .cm-editor";

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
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
