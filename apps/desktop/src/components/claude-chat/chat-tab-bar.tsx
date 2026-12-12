import type React from "react";
import { useCallback, useRef, useEffect } from "react";
import { PlusIcon, XIcon } from "lucide-react";
import { Tabs as TabsPrimitive } from "radix-ui";
import { useChatLabels } from "@/lib/chat-labels";
import { streamPhaseShortLabel } from "@/lib/claude-stream-heartbeat";
import { formatModShortcut, isMacPlatform } from "@/lib/chat-drawer-events";
import { useClaudeChatStore, type TabState } from "@/stores/claude-chat-store";
import { SessionSelector } from "./session-selector";
import { cn } from "@/lib/utils";

/**
 * Focus-scoped keyboard shortcut handler for chat tabs.
 * Attach to the chat drawer landmark `<aside>` (and `ChatTabBar` for standalone
 * usage) so Ctrl+Tab, Cmd/Ctrl+T, and Cmd/Ctrl+W only fire when focus is inside
 * the open chat drawer.
 */
export function handleChatTabShortcut(
  e: React.KeyboardEvent,
  enabled = true,
): boolean {
  if (!enabled || e.defaultPrevented) return false;

  const isMac = isMacPlatform();
  const state = useClaudeChatStore.getState();
  const { tabs: currentTabs, activeTabId: currentActive } = state;
  if (currentTabs.length === 0) return false;

  // Ctrl+Tab / Ctrl+Shift+Tab — tab switching (all platforms)
  if (e.ctrlKey && e.key === "Tab") {
    e.preventDefault();
    const idx = currentTabs.findIndex((t) => t.id === currentActive);
    if (e.shiftKey) {
      const prev = (idx - 1 + currentTabs.length) % currentTabs.length;
      state.setActiveTab(currentTabs[prev].id);
    } else {
      const next = (idx + 1) % currentTabs.length;
      state.setActiveTab(currentTabs[next].id);
    }
    return true;
  }

  const modKey = isMac ? e.metaKey : e.ctrlKey;
  const lowerKey = e.key.toLowerCase();

  // Cmd+T / Ctrl+T — new tab (drawer focus only)
  if (modKey && lowerKey === "t" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    state.createTab();
    return true;
  }

  // Cmd+W / Ctrl+W — close tab (drawer focus only)
  if (modKey && lowerKey === "w" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    state.closeTab(currentActive);
    return true;
  }

  return false;
}

export function ChatTabBar({ enabled = true }: { enabled?: boolean }) {
  const chatLabels = useChatLabels();
  const tabs = useClaudeChatStore((s) => s.tabs);
  const activeTabId = useClaudeChatStore((s) => s.activeTabId);
  const setActiveTab = useClaudeChatStore((s) => s.setActiveTab);
  const createTab = useClaudeChatStore((s) => s.createTab);
  const closeTab = useClaudeChatStore((s) => s.closeTab);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Scroll active tab into view when it changes
  useEffect(() => {
    const el = scrollRef.current?.querySelector(
      `[data-tab-id="${activeTabId}"]`,
    );
    el?.scrollIntoView?.({
      behavior: "smooth",
      block: "nearest",
      inline: "nearest",
    });
  }, [activeTabId]);

  const handleCreate = useCallback(() => {
    createTab();
  }, [createTab]);

  const handleClose = useCallback(
    (e: React.MouseEvent, tabId: string) => {
      e.stopPropagation();
      closeTab(tabId);
    },
    [closeTab],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      handleChatTabShortcut(e, enabled);
    },
    [enabled],
  );

  const newTabShortcut = formatModShortcut("T");

  return (
    <TabsPrimitive.Root
      value={activeTabId}
      onValueChange={setActiveTab}
      onKeyDown={handleKeyDown}
      className="flex items-center border-border border-b"
    >
      <TabsPrimitive.List
        ref={scrollRef}
        aria-label="Chat tabs"
        className="scrollbar-none flex min-w-0 flex-1 items-center overflow-x-auto"
      >
        {tabs.map((tab) => (
          <TabButton
            key={tab.id}
            tab={tab}
            isActive={tab.id === activeTabId}
            isLastTab={tabs.length <= 1}
            onClose={(e) => handleClose(e, tab.id)}
          />
        ))}
      </TabsPrimitive.List>
      <div className="flex shrink-0 items-center gap-0.5 pr-3">
        <button
          type="button"
          onClick={handleCreate}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="New tab"
          title={`New tab (${newTabShortcut} when chat is focused)`}
        >
          <PlusIcon className="size-3.5" />
        </button>
        <SessionSelector hidden={!chatLabels.showSessionHistory} />
      </div>
    </TabsPrimitive.Root>
  );
}

function TabButton({
  tab,
  isActive,
  isLastTab,
  onClose,
}: {
  tab: TabState;
  isActive: boolean;
  isLastTab: boolean;
  onClose: (e: React.MouseEvent) => void;
}) {
  const isStreaming = tab.isStreaming;
  const phaseHint = isStreaming
    ? streamPhaseShortLabel(tab.streamingPhase)
    : null;
  const tabTitle = phaseHint ? `${tab.title} — ${phaseHint}` : tab.title;

  return (
    <div
      className={cn(
        "group relative flex min-w-0 max-w-[160px] items-center gap-1.5 border-b-2 px-3 py-1.5 text-xs transition-colors",
        isActive
          ? "border-primary bg-muted/50 text-foreground"
          : "border-transparent text-muted-foreground hover:bg-muted/30 hover:text-foreground",
      )}
    >
      <TabsPrimitive.Trigger
        value={tab.id}
        data-tab-id={tab.id}
        title={tabTitle}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {/* Streaming indicator */}
        {isStreaming && (
          <span aria-hidden="true" className="relative flex size-2 shrink-0">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60" />
            <span className="relative inline-flex size-2 rounded-full bg-primary" />
          </span>
        )}
        <span className="truncate">{tab.title}</span>
        {phaseHint && !isActive && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {phaseHint}
          </span>
        )}
      </TabsPrimitive.Trigger>
      {/* Close button — sibling of TabsPrimitive.Trigger to avoid nested interactive elements */}
      {!isLastTab && !isStreaming && (
        <button
          type="button"
          aria-label={`Close ${tab.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onClose(e);
          }}
          className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-muted-foreground/20 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
        >
          <XIcon className="size-3" />
        </button>
      )}
    </div>
  );
}
