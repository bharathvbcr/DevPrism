import {
  useRef,
  useState,
  useCallback,
  useEffect,
  useLayoutEffect,
} from "react";
import {
  ChevronDownIcon,
  Maximize2Icon,
  MessageCircleIcon,
  Minimize2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import { toast } from "sonner";

import { cn } from "@/lib/utils";
import {
  CHAT_DRAWER_OPEN_EVENT,
  CHAT_DRAWER_TOGGLE_EVENT,
  focusChatComposer,
  type ChatDrawerOpenDetail,
} from "@/lib/chat-drawer-events";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { ChatMessages } from "./chat-messages";
import { ChatComposer } from "./chat-composer";
import { ChatTabBar, handleChatTabShortcut } from "./chat-tab-bar";
import { OllamaErrorHelp } from "@/components/ollama-error-help";
import { requestOllamaRefresh } from "@/lib/ollama-events";
import { classifyOllamaError } from "@/lib/ollama";

const MIN_HEIGHT = 260;
const DEFAULT_HEIGHT = 360;
const DOCKED_BORDER_RADIUS = "12px 12px 0 0";

export interface DrawerResizeHandleProps {
  minHeight: number;
  maxHeight: number;
  currentHeight: number;
  onMouseDown: (e: React.MouseEvent) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onCollapse: () => void;
}

export function DrawerResizeHandle({
  minHeight,
  maxHeight,
  currentHeight,
  onMouseDown,
  onKeyDown,
  onCollapse,
}: DrawerResizeHandleProps) {
  const clampedValueNow = Math.round(
    Math.min(Math.max(currentHeight, minHeight), maxHeight),
  );

  return (
    <div className="relative flex items-center justify-center">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize chat"
        aria-valuemin={Math.round(minHeight)}
        aria-valuemax={Math.round(maxHeight)}
        aria-valuenow={clampedValueNow}
        tabIndex={0}
        className="flex w-full cursor-row-resize items-center justify-center py-2.5 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onMouseDown={onMouseDown}
        onKeyDown={onKeyDown}
      >
        <div className="h-1 w-10 rounded-full bg-muted-foreground/30 transition-all group-hover:w-8" />
      </div>
      <button
        type="button"
        aria-label="Collapse chat"
        onClick={onCollapse}
        className="absolute top-1/2 left-1/2 ml-7 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
      >
        <ChevronDownIcon className="size-4" />
      </button>
    </div>
  );
}

export interface ClaudeChatDrawerProps {
  isDocked?: boolean;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  focusComposerRequest?: number;
  onClose?: () => void;
}

export function ClaudeChatDrawer({
  isDocked = false,
  isOpen: controlledIsOpen,
  onOpenChange,
  focusComposerRequest,
  onClose,
}: ClaudeChatDrawerProps = {}) {
  const anyStreaming = useClaudeChatStore((s) =>
    s.tabs.some((t) => t.isStreaming),
  );
  const error = useClaudeChatStore((s) => s.error);
  const clearMessages = useClaudeChatStore((s) => s.clearMessages);
  const retryLastPrompt = useClaudeChatStore((s) => s.retryLastPrompt);
  const hasMessages = useClaudeChatStore((s) => s.messages.length > 0);

  const handleErrorRetry = useCallback(() => {
    if (!error) return;
    const classified = classifyOllamaError(error);
    if (classified.kind === "unreachable") {
      requestOllamaRefresh();
    }
    void retryLastPrompt();
  }, [error, retryLastPrompt]);

  const isControlled =
    controlledIsOpen !== undefined || onOpenChange !== undefined;
  const [internalIsOpen, setInternalIsOpen] = useState(false);
  const effectiveIsOpen =
    controlledIsOpen !== undefined
      ? controlledIsOpen
      : isDocked
        ? true
        : internalIsOpen;
  const [isExpanded, setIsExpanded] = useState(false);
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [isDragging, setIsDragging] = useState(false);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const containerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const focusReturnRef = useRef<HTMLElement | null>(null);
  const prevEffectiveOpenRef = useRef(false);
  const hasDraggedRef = useRef(false);
  const heightRef = useRef(height);
  heightRef.current = height;

  const pendingAttachments = useClaudeChatStore((s) => s.pendingAttachments);

  // Auto-open floating drawer when streaming starts or a new attachment is added
  useEffect(() => {
    if (isDocked || isControlled) return;
    const shouldOpen = anyStreaming || pendingAttachments.length > 0;
    if (shouldOpen && !internalIsOpen) {
      setInternalIsOpen(true);
      const maxHeight = Math.max(
        MIN_HEIGHT,
        (containerSize.height || window.innerHeight) * 0.5,
      );
      const nextHeight = Math.max(maxHeight, MIN_HEIGHT);
      setHeight(nextHeight);
      heightRef.current = nextHeight;
      if (panelRef.current) {
        panelRef.current.style.height = `${nextHeight}px`;
      }
    }
  }, [
    anyStreaming,
    containerSize.height,
    internalIsOpen,
    isControlled,
    isDocked,
    pendingAttachments,
  ]);

  // Track the editor pane size so the drawer stays scoped to that panel.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const updateSize = () => {
      setContainerSize({
        width: container.clientWidth,
        height: container.clientHeight,
      });
    };

    updateSize();
    const resizeObserver = new ResizeObserver(updateSize);
    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, []);

  const captureReturnFocus = useCallback(() => {
    const el = document.activeElement as HTMLElement | null;
    if (
      el &&
      el !== document.body &&
      !containerRef.current?.contains(el) &&
      !panelRef.current?.contains(el)
    ) {
      focusReturnRef.current = el;
    }
  }, []);

  const restoreFocus = useCallback(() => {
    const el = focusReturnRef.current;
    focusReturnRef.current = null;
    if (!el) return;
    requestAnimationFrame(() => {
      if (el.isConnected) el.focus({ preventScroll: true });
    });
  }, []);

  // Capture the previously focused element before composer auto-focus runs.
  useLayoutEffect(() => {
    if (effectiveIsOpen && !prevEffectiveOpenRef.current) {
      captureReturnFocus();
    }
    prevEffectiveOpenRef.current = effectiveIsOpen;
  }, [effectiveIsOpen, captureReturnFocus]);

  // Honor explicit focus-composer requests (e.g. Cmd+Shift+J, Command Palette, Capture & Ask).
  useEffect(() => {
    if (!effectiveIsOpen || !focusComposerRequest) return;
    captureReturnFocus();
    const rafId = requestAnimationFrame(() => focusChatComposer());
    return () => cancelAnimationFrame(rafId);
  }, [effectiveIsOpen, focusComposerRequest, captureReturnFocus]);

  const openDrawer = useCallback(
    (options?: ChatDrawerOpenDetail) => {
      captureReturnFocus();
      if (onOpenChange) {
        onOpenChange(true);
      } else {
        setInternalIsOpen(true);
      }
      if (options?.focusComposer) {
        requestAnimationFrame(() => focusChatComposer());
      }
    },
    [captureReturnFocus, onOpenChange],
  );

  const closeDrawer = useCallback(() => {
    setIsExpanded(false);
    restoreFocus();
    if (onOpenChange) {
      onOpenChange(false);
    } else if (isDocked && onClose) {
      onClose();
    } else {
      setInternalIsOpen(false);
    }
  }, [isDocked, onClose, onOpenChange, restoreFocus]);

  const toggleDrawer = useCallback(() => {
    if (effectiveIsOpen) {
      closeDrawer();
      return;
    }
    openDrawer();
  }, [closeDrawer, effectiveIsOpen, openDrawer]);

  // Keyboard shortcuts and command palette dispatch toggle/open events.
  // In docked/controlled mode WorkspaceLayout owns these listeners so they work
  // even while the docked drawer is unmounted.
  useEffect(() => {
    if (isDocked || isControlled) return;
    const onToggle = () => toggleDrawer();
    const onOpen = (e: Event) =>
      openDrawer((e as CustomEvent<ChatDrawerOpenDetail>).detail);
    window.addEventListener(CHAT_DRAWER_TOGGLE_EVENT, onToggle);
    window.addEventListener(CHAT_DRAWER_OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener(CHAT_DRAWER_TOGGLE_EVENT, onToggle);
      window.removeEventListener(CHAT_DRAWER_OPEN_EVENT, onOpen);
    };
  }, [isControlled, isDocked, openDrawer, toggleDrawer]);

  // Escape exits fullscreen, then closes the drawer — but never while the user
  // is typing in the composer (let them keep their draft; the Close button is
  // there for that case).
  useEffect(() => {
    if (!effectiveIsOpen && !isExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isExpanded) {
        setIsExpanded(false);
        return;
      }
      const el = document.activeElement as HTMLElement | null;
      const typing =
        el?.tagName === "TEXTAREA" ||
        el?.tagName === "INPUT" ||
        el?.isContentEditable === true;
      if (!typing) closeDrawer();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeDrawer, effectiveIsOpen, isExpanded]);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (isExpanded) return;

      e.preventDefault();
      setIsDragging(true);
      hasDraggedRef.current = false;

      const startY = e.clientY;
      const startHeight = heightRef.current;

      const handleMouseMove = (e: MouseEvent) => {
        hasDraggedRef.current = true;
        const paneHeight =
          containerRef.current?.clientHeight || window.innerHeight;
        const maxHeight = Math.max(MIN_HEIGHT, paneHeight * 0.5);
        const delta = startY - e.clientY;
        const newHeight = Math.min(
          Math.max(startHeight + delta, MIN_HEIGHT),
          maxHeight,
        );
        heightRef.current = newHeight;
        if (panelRef.current) {
          panelRef.current.style.height = `${newHeight}px`;
        }
      };

      const handleMouseUp = () => {
        setIsDragging(false);
        setHeight(heightRef.current);
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
      };

      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    },
    [isExpanded],
  );

  const panelStyle = (): React.CSSProperties => {
    const paneHeight = containerSize.height || window.innerHeight;
    if (!effectiveIsOpen && !isExpanded) {
      return { height: 0, width: "100%", borderRadius: DOCKED_BORDER_RADIUS };
    }
    if (isExpanded) {
      return {
        height: paneHeight,
        width: "100%",
        borderRadius: 0,
      };
    }
    // Clamp to the editor pane so a stored height never overflows after resize.
    const clampedHeight = Math.min(
      Math.max(height, MIN_HEIGHT),
      Math.max(MIN_HEIGHT, paneHeight),
    );
    return {
      height: clampedHeight,
      minHeight: MIN_HEIGHT,
      width: "100%",
      borderRadius: DOCKED_BORDER_RADIUS,
    };
  };

  const handleClose = closeDrawer;

  // Clearing is one-click (no confirm dialog, to keep this common action
  // low-friction) but recoverable: snapshot the active tab's messages first,
  // then offer an Undo toast that restores them. Note that Undo restores the
  // visible transcript only — the native runtime's per-tab memory is not
  // re-seeded, same as continuing a fresh conversation.
  const handleClearChat = useCallback(() => {
    const { activeTabId, messages } = useClaudeChatStore.getState();
    const prevMessages = messages;
    clearMessages();
    if (prevMessages.length === 0) return;
    toast("Chat cleared", {
      action: {
        label: "Undo",
        onClick: () => {
          useClaudeChatStore.setState((s) => ({
            tabs: s.tabs.map((t) =>
              t.id === activeTabId ? { ...t, messages: prevMessages } : t,
            ),
            ...(s.activeTabId === activeTabId
              ? { messages: prevMessages }
              : {}),
          }));
        },
      },
    });
  }, [clearMessages]);

  const clearButton = (
    <button
      type="button"
      onClick={handleClearChat}
      disabled={!hasMessages || anyStreaming}
      className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
      aria-label="Clear chat"
      title={
        anyStreaming
          ? "Stop the response before clearing"
          : !hasMessages
            ? "Nothing to clear yet"
            : "Clear chat"
      }
    >
      <Trash2Icon className="size-4" />
    </button>
  );

  const headerActions = (
    <div className="flex items-center gap-1">
      {clearButton}
      <button
        type="button"
        onClick={handleClose}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Close chat"
        title="Close chat"
      >
        <XIcon className="size-4" />
      </button>
    </div>
  );

  const handleDrawerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      handleChatTabShortcut(e, effectiveIsOpen);
    },
    [effectiveIsOpen],
  );

  const handleResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const delta = e.key === "ArrowUp" ? 24 : -24;
      const clampedHeight = Math.min(
        Math.max(heightRef.current + delta, MIN_HEIGHT),
        Math.max(MIN_HEIGHT, containerSize.height || window.innerHeight),
      );
      heightRef.current = clampedHeight;
      setHeight(clampedHeight);
      if (panelRef.current) {
        panelRef.current.style.height = `${clampedHeight}px`;
      }
    },
    [containerSize.height],
  );

  const maxDrawerHeight = Math.max(
    MIN_HEIGHT,
    containerSize.height || window.innerHeight,
  );

  if (isDocked) {
    if (!effectiveIsOpen) {
      return null;
    }
    return (
      <aside
        ref={panelRef}
        aria-label="AI Assistant"
        onKeyDown={handleDrawerKeyDown}
        className="flex h-full w-full select-none flex-col overflow-hidden border-border border-l bg-background"
      >
        <div className="flex h-9 shrink-0 items-center justify-between border-border border-b bg-muted/40 px-3">
          <div className="flex items-center gap-2">
            <MessageCircleIcon className="size-4 text-foreground" />
            <span className="font-medium text-foreground text-xs">
              AI Assistant
            </span>
            {anyStreaming && (
              <span
                role="status"
                aria-live="polite"
                className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-[11px] text-primary"
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 animate-pulse rounded-full bg-primary"
                />
                Streaming
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {clearButton}
            <button
              type="button"
              onClick={closeDrawer}
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Close Assistant"
            >
              <XIcon className="size-4" />
            </button>
          </div>
        </div>

        <ChatTabBar enabled={effectiveIsOpen} />

        {error && (
          <div
            role="alert"
            className="mx-3 mt-2 mb-1 flex items-start gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-destructive-tint-foreground text-xs"
          >
            <div className="min-w-0 flex-1">
              <OllamaErrorHelp error={error} onRetry={handleErrorRetry} />
            </div>
          </div>
        )}

        <div className="relative min-h-0 flex-1 overflow-hidden">
          <ChatMessages />
        </div>

        <ChatComposer isOpen={effectiveIsOpen} />
      </aside>
    );
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        "pointer-events-none absolute inset-0 z-10 flex flex-col justify-end transition-[padding] duration-300 ease-out",
        isExpanded ? "p-0" : "pb-0",
      )}
    >
      {/* Floating toggle button */}
      <button
        type="button"
        onClick={() => openDrawer()}
        tabIndex={effectiveIsOpen ? -1 : 0}
        aria-hidden={effectiveIsOpen}
        className={cn(
          "pointer-events-auto absolute right-4 bottom-4 flex size-12 items-center justify-center rounded-full border border-border bg-background shadow-lg transition-all duration-300 ease-out hover:scale-105 hover:shadow-xl",
          effectiveIsOpen
            ? "pointer-events-none scale-50 opacity-0"
            : "scale-100 opacity-100",
          anyStreaming &&
            !effectiveIsOpen &&
            "ring-2 ring-primary/40 ring-offset-2 ring-offset-background",
        )}
        aria-label={
          anyStreaming ? "Open AI Assistant (responding)" : "Open AI Assistant"
        }
      >
        <MessageCircleIcon className="size-5 text-foreground" />
        {anyStreaming && !effectiveIsOpen && (
          <span className="absolute -top-0.5 -right-0.5 flex size-3">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60 opacity-75" />
            <span className="relative inline-flex size-3 rounded-full bg-primary" />
          </span>
        )}
      </button>

      {/* Chat panel */}
      <aside
        ref={panelRef}
        aria-label="AI Assistant"
        aria-hidden={!effectiveIsOpen}
        inert={!effectiveIsOpen}
        onKeyDown={handleDrawerKeyDown}
        className={cn(
          "pointer-events-auto flex w-full flex-col overflow-hidden border bg-background transition-[height,max-width,border-radius,border-color,box-shadow,opacity,transform] duration-300 ease-out",
          isExpanded
            ? "border-transparent shadow-none"
            : "border-border border-t shadow-lg",
          effectiveIsOpen
            ? "scale-100 opacity-100"
            : "pointer-events-none origin-bottom scale-95 opacity-0",
          isDragging && "!transition-none",
        )}
        style={panelStyle()}
      >
        {/* Header with drag handle, tab bar, and session selector */}
        {isExpanded ? (
          <>
            <div className="flex items-center justify-between border-border border-b px-2 py-1">
              <button
                type="button"
                onClick={() => setIsExpanded(false)}
                className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Exit fullscreen"
              >
                <Minimize2Icon className="size-4" />
              </button>
              {headerActions}
            </div>
            <ChatTabBar enabled={effectiveIsOpen} />
          </>
        ) : (
          <>
            <div className="group relative">
              <DrawerResizeHandle
                minHeight={MIN_HEIGHT}
                maxHeight={maxDrawerHeight}
                currentHeight={height}
                onMouseDown={handleMouseDown}
                onKeyDown={handleResizeKeyDown}
                onCollapse={closeDrawer}
              />
              <div className="absolute top-1/2 left-2 flex -translate-y-1/2 items-center gap-1">
                <button
                  type="button"
                  onClick={() => setIsExpanded(true)}
                  className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label="Fullscreen"
                >
                  <Maximize2Icon className="size-4" />
                </button>
              </div>
              <div className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-1">
                {headerActions}
              </div>
            </div>
            <ChatTabBar enabled={effectiveIsOpen} />
          </>
        )}

        {/* Error banner — for the native Ollama agent this renders actionable
            remediation (classified message + Change model / Dismiss); otherwise
            it degrades to the raw error string. */}
        {error && (
          <div
            role="alert"
            className="mx-3 mt-2 mb-1 flex items-start gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-destructive-tint-foreground text-xs"
          >
            <div className="min-w-0 flex-1">
              <OllamaErrorHelp error={error} onRetry={handleErrorRetry} />
            </div>
          </div>
        )}

        {/* Messages area */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <ChatMessages />
        </div>

        {/* Composer */}
        <ChatComposer isOpen={effectiveIsOpen} />
      </aside>
    </div>
  );
}
