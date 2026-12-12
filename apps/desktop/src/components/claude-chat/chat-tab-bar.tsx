import { memo, useCallback, useRef, useEffect } from "react";
import { PlusIcon, XIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useChatLabels } from "@/lib/chat-labels";
import { streamPhaseShortLabel } from "@/lib/claude-stream-heartbeat";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { SessionSelector } from "./session-selector";
import { cn } from "@/lib/utils";

export const ChatTabBar = memo(function ChatTabBar({
  enabled = true,
}: {
  enabled?: boolean;
}) {
  const chatLabels = useChatLabels();
  const tabIds = useClaudeChatStore(useShallow((s) => s.tabs.map((t) => t.id)));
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
    el?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
      inline: "nearest",
    });
  }, [activeTabId]);

  // Keyboard shortcuts: Ctrl+Tab / Ctrl+Shift+Tab to switch tabs, Ctrl+T new, Ctrl+W close
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const isMac = navigator.platform.startsWith("Mac");
      const state = useClaudeChatStore.getState();
      const { tabs: currentTabs, activeTabId: currentActive } = state;
      if (currentTabs.length === 0) return;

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
        return;
      }

      // Cmd+T / Ctrl+T — new tab
      const modKey = isMac ? e.metaKey : e.ctrlKey;
      if (modKey && e.key === "t" && !e.shiftKey) {
        e.preventDefault();
        state.createTab();
        return;
      }

      // Cmd+W / Ctrl+W — close tab
      if (modKey && e.key === "w" && !e.shiftKey) {
        e.preventDefault();
        state.closeTab(currentActive);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled]);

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

  const handleTabListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const targetTab = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[role="tab"]',
      );
      if (!targetTab) return;

      const currentTabs = useClaudeChatStore.getState().tabs;
      if (currentTabs.length === 0) return;

      const currentTabId = targetTab.getAttribute("data-tab-id");
      const currentIdx = currentTabs.findIndex((t) => t.id === currentTabId);
      if (currentIdx === -1) return;

      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") {
        nextIdx = (currentIdx + 1) % currentTabs.length;
      } else if (e.key === "ArrowLeft") {
        nextIdx = (currentIdx - 1 + currentTabs.length) % currentTabs.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = currentTabs.length - 1;
      }

      if (nextIdx === null) return;
      e.preventDefault();
      const nextTabId = currentTabs[nextIdx].id;
      setActiveTab(nextTabId);
      scrollRef.current
        ?.querySelector<HTMLButtonElement>(
          `[role="tab"][data-tab-id="${nextTabId}"]`,
        )
        ?.focus();
    },
    [setActiveTab],
  );

  return (
    <div className="flex items-center border-border border-b">
      <div
        ref={scrollRef}
        role="tablist"
        aria-label="Chat tabs"
        onKeyDown={handleTabListKeyDown}
        className="scrollbar-none flex min-w-0 flex-1 items-center overflow-x-auto"
      >
        {tabIds.map((tabId) => (
          <TabButton
            key={tabId}
            tabId={tabId}
            isActive={tabId === activeTabId}
            isLastTab={tabIds.length <= 1}
            onSelect={setActiveTab}
            onClose={handleClose}
          />
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 pr-3">
        <button
          type="button"
          onClick={handleCreate}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label="New tab"
        >
          <PlusIcon className="size-3.5" />
        </button>
        <SessionSelector hidden={!chatLabels.showSessionHistory} />
      </div>
    </div>
  );
});

const TabButton = memo(function TabButton({
  tabId,
  isActive,
  isLastTab,
  onSelect,
  onClose,
}: {
  tabId: string;
  isActive: boolean;
  isLastTab: boolean;
  onSelect: (tabId: string) => void;
  onClose: (e: React.MouseEvent, tabId: string) => void;
}) {
  const tabMeta = useClaudeChatStore(
    useShallow((s) => {
      const tab = s.tabs.find((t) => t.id === tabId);
      return tab
        ? {
            title: tab.title,
            isStreaming: tab.isStreaming,
            streamingPhase: tab.streamingPhase,
          }
        : null;
    }),
  );

  if (!tabMeta) return null;

  const isStreaming = tabMeta.isStreaming;
  const phaseHint = isStreaming
    ? streamPhaseShortLabel(tabMeta.streamingPhase)
    : null;
  const tabTitle = phaseHint
    ? `${tabMeta.title} — ${phaseHint}`
    : tabMeta.title;

  return (
    <div
      className={cn(
        "group relative flex min-w-0 max-w-[160px] items-center gap-1.5 border-b-2 px-3 py-1.5 text-xs transition-colors",
        isActive
          ? "border-primary bg-muted/50 text-foreground"
          : "border-transparent text-muted-foreground hover:bg-muted/30 hover:text-foreground",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={isActive}
        tabIndex={isActive ? 0 : -1}
        data-tab-id={tabId}
        onClick={() => onSelect(tabId)}
        title={tabTitle}
        className="flex min-w-0 flex-1 items-center gap-1.5"
      >
        {/* Streaming indicator */}
        {isStreaming && (
          <span className="relative flex size-2 shrink-0">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60" />
            <span className="relative inline-flex size-2 rounded-full bg-primary" />
          </span>
        )}
        <span className="truncate">{tabMeta.title}</span>
        {phaseHint && !isActive && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {phaseHint}
          </span>
        )}
      </button>
      {/* Close button — hidden for the last remaining tab or when streaming on this tab */}
      {!isLastTab && !isStreaming && (
        <button
          type="button"
          aria-label={`Close ${tabMeta.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onClose(e, tabId);
          }}
          className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-muted-foreground/20 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
        >
          <XIcon className="size-3" />
        </button>
      )}
    </div>
  );
});
