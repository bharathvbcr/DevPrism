import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatTabBar } from "@/components/claude-chat/chat-tab-bar";
import { ClaudeChatDrawer } from "@/components/claude-chat/claude-chat-drawer";
import { useClaudeChatStore, type TabState } from "@/stores/claude-chat-store";

vi.mock("@/hooks/use-claude-events", () => ({
  useClaudeEvents: () => {},
}));

vi.mock("@/components/claude-chat/chat-messages", () => ({
  ChatMessages: () => <div data-testid="mock-chat-messages" />,
}));

vi.mock("@/components/claude-chat/chat-composer", () => ({
  ChatComposer: ({ isOpen }: { isOpen: boolean }) => (
    <textarea
      aria-label="Chat composer"
      data-testid="mock-chat-composer"
      disabled={!isOpen}
    />
  ),
}));

vi.mock("@/components/claude-chat/session-selector", () => ({
  SessionSelector: () => <div data-testid="mock-session-selector" />,
}));

function makeTab(id: string, title: string): TabState {
  const base = useClaudeChatStore.getState().tabs[0];
  return {
    ...base,
    id,
    title,
    isStreaming: false,
    streamingPhase: null,
    messages: [],
  };
}

describe("ChatTabBar Radix tabs and focus-scoped shortcuts", () => {
  const originalPlatform = navigator.platform;

  beforeEach(() => {
    Object.defineProperty(navigator, "platform", {
      value: "MacIntel",
      configurable: true,
    });
    const t1 = makeTab("seed-tab-1", "First chat");
    const t2 = makeTab("seed-tab-2", "Second chat");
    useClaudeChatStore.setState({
      tabs: [t1, t2],
      activeTabId: "seed-tab-1",
      messages: [],
      isStreaming: false,
      error: null,
      pendingAttachments: [],
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, "platform", {
      value: originalPlatform,
      configurable: true,
    });
  });

  it("exposes Radix tablist/tab semantics, aria-selected, sibling close buttons, and arrow-key roving focus", async () => {
    const user = userEvent.setup();
    render(<ChatTabBar />);

    const tablist = screen.getByRole("tablist", { name: "Chat tabs" });
    expect(tablist).toBeInTheDocument();

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");

    // Close buttons are siblings of the tab trigger, never nested inside it
    const closeFirst = screen.getByRole("button", {
      name: "Close First chat",
    });
    const closeSecond = screen.getByRole("button", {
      name: "Close Second chat",
    });
    expect(tabs[0].contains(closeFirst)).toBe(false);
    expect(tabs[1].contains(closeSecond)).toBe(false);
    expect(closeFirst.className).toContain("size-6");
    expect(closeFirst.className).toContain("min-h-6");
    expect(closeFirst.className).toContain("min-w-6");
    expect(closeSecond.className).toContain("size-6");

    // Arrow-key roving focus moves to the next tab and updates selection
    tabs[0].focus();
    await user.keyboard("{ArrowRight}");

    expect(tabs[1]).toHaveFocus();
    expect(useClaudeChatStore.getState().activeTabId).toBe("seed-tab-2");
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(tabs[0]).toHaveAttribute("aria-selected", "false");

    // Clicking the sibling close button closes the tab
    await user.click(closeSecond);
    expect(useClaudeChatStore.getState().tabs).toHaveLength(1);
    expect(useClaudeChatStore.getState().tabs[0]?.id).toBe("seed-tab-1");
  });

  it("runs Cmd/Ctrl+T, Cmd/Ctrl+W, and Ctrl+Tab when focus is inside the open chat drawer and ignores them outside", () => {
    render(
      <div>
        <textarea aria-label="LaTeX editor" />
        <ClaudeChatDrawer isDocked />
      </div>,
    );

    const editor = screen.getByLabelText("LaTeX editor");
    const composer = screen.getByLabelText("Chat composer");

    // Outside focus (in editor): shortcuts must NOT fire
    editor.focus();
    fireEvent.keyDown(editor, { key: "t", metaKey: true });
    expect(useClaudeChatStore.getState().tabs).toHaveLength(2);

    fireEvent.keyDown(editor, { key: "w", metaKey: true });
    expect(useClaudeChatStore.getState().tabs).toHaveLength(2);

    fireEvent.keyDown(editor, { key: "Tab", ctrlKey: true });
    expect(useClaudeChatStore.getState().activeTabId).toBe("seed-tab-1");

    // Inside drawer focus: Ctrl+Tab switches tab
    composer.focus();
    fireEvent.keyDown(composer, { key: "Tab", ctrlKey: true });
    expect(useClaudeChatStore.getState().activeTabId).toBe("seed-tab-2");

    // Inside drawer focus: Cmd+T creates a new tab
    fireEvent.keyDown(composer, { key: "t", metaKey: true });
    expect(useClaudeChatStore.getState().tabs).toHaveLength(3);

    // Inside drawer focus: Cmd+W closes the active tab
    fireEvent.keyDown(composer, { key: "w", metaKey: true });
    expect(useClaudeChatStore.getState().tabs).toHaveLength(2);
  });

  it("does not run tab shortcuts when the floating drawer is closed", () => {
    const { container } = render(<ClaudeChatDrawer />);

    const aside = container.querySelector('aside[aria-label="AI Assistant"]');
    expect(aside).toBeInTheDocument();
    expect(aside).toHaveAttribute("inert");

    // Even if a keydown event is dispatched inside the closed floating drawer, enabled=false blocks it
    fireEvent.keyDown(aside!, { key: "t", metaKey: true });
    expect(useClaudeChatStore.getState().tabs).toHaveLength(2);

    fireEvent.keyDown(aside!, { key: "w", metaKey: true });
    expect(useClaudeChatStore.getState().tabs).toHaveLength(2);

    fireEvent.keyDown(aside!, { key: "Tab", ctrlKey: true });
    expect(useClaudeChatStore.getState().activeTabId).toBe("seed-tab-1");
  });
});
