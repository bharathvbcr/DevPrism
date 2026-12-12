import { memo, useCallback, useRef, useEffect } from "react";
import { PlusIcon, XIcon } from "lucide-react";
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
  const tabOrder = useClaudeChatStore((s) => s.tabOrder);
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
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!enabled) return;
      const isMac = navigator.platform.startsWith("Mac");
      const state = useClaudeChatStore.getState();
      const { tabOrder: currentTabOrder, activeTabId: currentActive } = state;
      if (currentTabOrder.length === 0) return;

      // Ctrl+Tab / Ctrl+Shift+Tab — tab switching (all platforms)
      if (e.ctrlKey && e.key === "Tab") {
        e.preventDefault();
        const idx = currentTabOrder.indexOf(currentActive);
        if (e.shiftKey) {
          const prev =
            (idx - 1 + currentTabOrder.length) % currentTabOrder.length;
          state.setActiveTab(currentTabOrder[prev]);
        } else {
          const next = (idx + 1) % currentTabOrder.length;
          state.setActiveTab(currentTabOrder[next]);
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

  return (
    <div className="flex items-center border-border border-b">
      <div
        ref={scrollRef}
        className="scrollbar-none flex min-w-0 flex-1 items-center overflow-x-auto"
      >
        {tabOrder.map((tabId) => (
          <TabButton
            key={tabId}
            tabId={tabId}
            isActive={tabId === activeTabId}
            isLastTab={tabOrder.length <= 1}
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
  const tab = useClaudeChatStore((s) => s.tabMetaById[tabId]);
  if (!tab) return null;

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
      <button
        type="button"
        data-tab-id={tab.id}
        onClick={() => onSelect(tab.id)}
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
        <span className="truncate">{tab.title}</span>
        {phaseHint && !isActive && (
          <span className="shrink-0 text-[10px] text-muted-foreground/70">
            {phaseHint}
          </span>
        )}
      </button>
      {/* Close button — hidden for the last remaining tab or when streaming on this tab */}
      {!isLastTab && !isStreaming && (
        <button
          type="button"
          aria-label="Close tab"
          onClick={(e) => {
            e.stopPropagation();
            onClose(e, tab.id);
          }}
          className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-muted-foreground/20 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
        >
          <XIcon className="size-3" />
        </button>
      )}
    </div>
  );
});
