import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  type DocumentPaneId,
  type WorkspacePaneId,
  getWorkspacePaneFromTarget,
  hasActiveModalOrOverlay,
  isEditableTarget,
  isTargetWithinModalOrOverlay,
} from "@/lib/dom-event-scope";

export type { DocumentPaneId, WorkspacePaneId };

export interface ScopedShortcutOptions {
  /** Workspace pane that owns this shortcut. */
  scope: WorkspacePaneId;
  /** Return true if the keyboard event matches this shortcut. */
  match: (event: KeyboardEvent) => boolean;
  /** Invoked when the shortcut matches and is routed to this scope. */
  handler: (event: KeyboardEvent) => void;
  /** When false, the handler is not eligible to receive shortcuts. Defaults to true. */
  enabled?: boolean;
  /**
   * Whether the shortcut may run when focus/target is an editable element
   * (input, textarea, contenteditable, CodeMirror). Defaults to false.
   */
  allowEditable?: boolean;
  /**
   * When true and focus is outside any workspace pane (e.g. `document.body`
   * or a neutral workspace region), allows fallback routing to the last active
   * document pane (`editor`, then visible `preview`). Defaults to false.
   */
  allowDocumentFallback?: boolean;
  /**
   * Optional container ref used to identify the pane when rendered standalone
   * outside a `[data-workspace-pane]` wrapper (e.g. in isolated component tests).
   */
  containerRef?: RefObject<Element | null>;
}

interface ScopedShortcutRegistration {
  scope: WorkspacePaneId;
  match: (event: KeyboardEvent) => boolean;
  handler: (event: KeyboardEvent) => void;
  enabled: boolean;
  allowEditable: boolean;
  allowDocumentFallback: boolean;
  containerRef?: RefObject<Element | null>;
}

type FocusChangeListener = (activePane: WorkspacePaneId | null) => void;

const DOCUMENT_FALLBACK_ORDER: readonly DocumentPaneId[] = [
  "editor",
  "preview",
];

function isDocumentPane(pane: WorkspacePaneId | null): pane is DocumentPaneId {
  return pane === "editor" || pane === "preview";
}

function getEffectiveEventTarget(event: KeyboardEvent): EventTarget | null {
  const target = event.target;
  if (
    target instanceof Node &&
    target !== document &&
    target !== document.body &&
    target !== document.documentElement
  ) {
    return target;
  }
  return typeof document !== "undefined" ? document.activeElement : null;
}

function isNeutralTarget(target: EventTarget | null): boolean {
  if (!target) return true;
  if (typeof window !== "undefined" && target === window) return true;
  if (typeof document !== "undefined") {
    if (
      target === document ||
      target === document.body ||
      target === document.documentElement
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Lightweight external focus-scope and shortcut manager.
 * Stores active-pane state in plain fields rather than React state so focus
 * transitions never trigger re-renders across workspace pane trees.
 */
export class WorkspaceFocusManager {
  private activePane: WorkspacePaneId | null = null;
  private lastDocumentPane: DocumentPaneId | null = null;
  private readonly registrations = new Set<ScopedShortcutRegistration>();
  private readonly listeners = new Set<FocusChangeListener>();
  private keydownAttached = false;

  getActivePane(): WorkspacePaneId | null {
    return this.activePane;
  }

  getLastDocumentPane(): DocumentPaneId | null {
    return this.lastDocumentPane;
  }

  setActivePane(pane: WorkspacePaneId | null): void {
    const changed = this.activePane !== pane;
    this.activePane = pane;
    if (isDocumentPane(pane)) {
      this.lastDocumentPane = pane;
    }
    if (changed) {
      for (const listener of this.listeners) {
        listener(pane);
      }
    }
  }

  subscribe(listener: FocusChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  register(registration: ScopedShortcutRegistration): () => void {
    this.registrations.add(registration);
    this.syncKeydownListener();
    return () => {
      this.registrations.delete(registration);
      this.syncKeydownListener();
    };
  }

  handleDomInteraction(target: EventTarget | null): void {
    if (isTargetWithinModalOrOverlay(target)) {
      // Suspend active pane while an overlay holds focus, but preserve
      // lastDocumentPane so Cmd/Ctrl+F falls back cleanly after it closes.
      this.setActivePane(null);
      return;
    }
    const pane = getWorkspacePaneFromTarget(target);
    this.setActivePane(pane);
  }

  private syncKeydownListener(): void {
    if (typeof window === "undefined") return;
    if (this.registrations.size > 0 && !this.keydownAttached) {
      window.addEventListener("keydown", this.handleKeyDown);
      this.keydownAttached = true;
    } else if (this.registrations.size === 0 && this.keydownAttached) {
      window.removeEventListener("keydown", this.handleKeyDown);
      this.keydownAttached = false;
    }
  }

  private resolvePaneFromRegistrations(
    target: EventTarget | null,
  ): WorkspacePaneId | null {
    if (!(target instanceof Node) || isNeutralTarget(target)) {
      return null;
    }
    for (const reg of this.registrations) {
      if (!reg.enabled) continue;
      const container = reg.containerRef?.current;
      if (container?.contains(target)) {
        return reg.scope;
      }
    }
    return null;
  }

  private resolveTargetPane(event: KeyboardEvent): WorkspacePaneId | null {
    const directPane = getWorkspacePaneFromTarget(event.target);
    if (directPane) {
      this.setActivePane(directPane);
      return directPane;
    }

    const directContainerPane = this.resolvePaneFromRegistrations(event.target);
    if (directContainerPane) {
      return directContainerPane;
    }

    const activeElement =
      typeof document !== "undefined" ? document.activeElement : null;
    const activeElPane = getWorkspacePaneFromTarget(activeElement);
    if (activeElPane) {
      this.setActivePane(activeElPane);
      return activeElPane;
    }

    const activeContainerPane =
      this.resolvePaneFromRegistrations(activeElement);
    if (activeContainerPane) {
      return activeContainerPane;
    }

    // If focus is on document.body (e.g. after clicking a non-focusable PDF
    // canvas), honour the last tracked active pane from pointerdown/focusin.
    if (isNeutralTarget(event.target) && isNeutralTarget(activeElement)) {
      return this.activePane;
    }

    return null;
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;
    if (hasActiveModalOrOverlay()) return;

    const effectiveTarget = getEffectiveEventTarget(event);
    const editable = isEditableTarget(effectiveTarget);
    const resolvedPane = this.resolveTargetPane(event);

    if (resolvedPane !== null) {
      for (const reg of this.registrations) {
        if (!reg.enabled || reg.scope !== resolvedPane) continue;
        if (editable && !reg.allowEditable) continue;
        if (reg.match(event)) {
          reg.handler(event);
          return;
        }
      }
      return;
    }

    // No pane is currently active (e.g. focus is on document.body after closing
    // a modal or clicking a neutral workspace region). Try document-pane
    // fallback in deterministic order: lastDocumentPane, then editor, then preview.
    const fallbackOrder: DocumentPaneId[] = [];
    if (this.lastDocumentPane) {
      fallbackOrder.push(this.lastDocumentPane);
    }
    for (const pane of DOCUMENT_FALLBACK_ORDER) {
      if (!fallbackOrder.includes(pane)) {
        fallbackOrder.push(pane);
      }
    }

    for (const pane of fallbackOrder) {
      for (const reg of this.registrations) {
        if (!reg.enabled || !reg.allowDocumentFallback || reg.scope !== pane) {
          continue;
        }
        if (editable && !reg.allowEditable) continue;
        if (reg.match(event)) {
          reg.handler(event);
          return;
        }
      }
    }
  };

  dispose(): void {
    this.registrations.clear();
    this.listeners.clear();
    this.syncKeydownListener();
  }
}

const defaultFallbackManager = new WorkspaceFocusManager();

const WorkspaceFocusContext = createContext<WorkspaceFocusManager | null>(null);

export function WorkspaceFocusProvider({ children }: { children: ReactNode }) {
  const managerRef = useRef<WorkspaceFocusManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new WorkspaceFocusManager();
  }
  const manager = managerRef.current;

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      manager.handleDomInteraction(event.target);
    };
    const onPointerDown = (event: PointerEvent) => {
      manager.handleDomInteraction(event.target);
    };

    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [manager]);

  useEffect(() => {
    return () => {
      manager.dispose();
    };
  }, [manager]);

  return (
    <WorkspaceFocusContext.Provider value={manager}>
      {children}
    </WorkspaceFocusContext.Provider>
  );
}

export function useWorkspaceFocus(): WorkspaceFocusManager {
  return useContext(WorkspaceFocusContext) ?? defaultFallbackManager;
}

export function useScopedShortcut(options: ScopedShortcutOptions): void {
  const manager = useWorkspaceFocus();
  const registrationRef = useRef<ScopedShortcutRegistration>({
    scope: options.scope,
    match: options.match,
    handler: options.handler,
    enabled: options.enabled ?? true,
    allowEditable: options.allowEditable ?? false,
    allowDocumentFallback: options.allowDocumentFallback ?? false,
    containerRef: options.containerRef,
  });

  // Keep latest callbacks and flags in sync without re-registering on every render.
  registrationRef.current.scope = options.scope;
  registrationRef.current.match = options.match;
  registrationRef.current.handler = options.handler;
  registrationRef.current.enabled = options.enabled ?? true;
  registrationRef.current.allowEditable = options.allowEditable ?? false;
  registrationRef.current.allowDocumentFallback =
    options.allowDocumentFallback ?? false;
  registrationRef.current.containerRef = options.containerRef;

  useEffect(() => {
    return manager.register(registrationRef.current);
  }, [manager]);
}
