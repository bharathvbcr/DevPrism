import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTabBar } from "@/components/claude-chat/chat-tab-bar";
import {
  CLAUDE_CODE_PROVIDER_ID,
  useClaudeChatStore,
  type TabState,
} from "@/stores/claude-chat-store";

vi.mock("@/components/claude-chat/session-selector", () => ({
  SessionSelector: () => null,
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

function makeTab(id: string, title: string): TabState {
  return {
    id,
    title,
    projectPath: "/proj",
    sessionId: null,
    providerKey: CLAUDE_CODE_PROVIDER_ID,
    sessionProviderKey: CLAUDE_CODE_PROVIDER_ID,
    messages: [],
    isStreaming: false,
    streamingStartedAt: null,
    streamingPhase: null,
    error: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    draft: { input: "", pinnedContexts: [] },
  };
}

describe("ChatTabBar ARIA tablist semantics and shortcut gating", () => {
  const originalActions = {
    setActiveTab: useClaudeChatStore.getState().setActiveTab,
    createTab: useClaudeChatStore.getState().createTab,
    closeTab: useClaudeChatStore.getState().closeTab,
  };

  beforeEach(() => {
    const tabs = [
      makeTab("tab-1", "First Chat"),
      makeTab("tab-2", "Second Chat"),
      makeTab("tab-3", "Third Chat"),
    ];
    useClaudeChatStore.setState({
      tabs,
      activeTabId: "tab-1",
      activeProjectPath: "/proj",
      messages: [],
      sessionId: null,
      isStreaming: false,
      streamingStartedAt: null,
      streamingPhase: null,
      error: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      pendingAttachments: [],
      pendingComposerInput: null,
      pendingPinnedContextRemovalLabels: [],
      _cancelledTabs: new Set(),
      setActiveTab: originalActions.setActiveTab,
      createTab: originalActions.createTab,
      closeTab: originalActions.closeTab,
    });
  });

  it("exposes role=tablist, role=tab, aria-selected, roving tabIndex, and descriptive close labels", () => {
    render(<ChatTabBar enabled={true} />);

    const tablist = screen.getByRole("tablist", { name: "Chat tabs" });
    expect(tablist).toBeInTheDocument();

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);

    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");
    expect(tabs[1]).toHaveAttribute("tabindex", "-1");
    expect(tabs[2]).toHaveAttribute("aria-selected", "false");
    expect(tabs[2]).toHaveAttribute("tabindex", "-1");

    expect(
      screen.getByRole("button", { name: "Close First Chat" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close Second Chat" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close Third Chat" }),
    ).toBeInTheDocument();
  });

  it("does not attach or invoke global shortcuts when enabled={false}", () => {
    const setActiveTab = vi.fn();
    const createTab = vi.fn();
    const closeTab = vi.fn();
    useClaudeChatStore.setState({ setActiveTab, createTab, closeTab });

    const addSpy = vi.spyOn(window, "addEventListener");
    render(<ChatTabBar enabled={false} />);

    expect(
      addSpy.mock.calls.filter(([eventName]) => eventName === "keydown"),
    ).toHaveLength(0);
    addSpy.mockRestore();

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    fireEvent.keyDown(window, { key: "t", metaKey: true });
    fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    fireEvent.keyDown(window, { key: "w", metaKey: true });

    expect(setActiveTab).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("moves focus and switches tabs with ArrowRight, ArrowLeft, Home, and End", () => {
    render(<ChatTabBar enabled={true} />);

    const tabs = screen.getAllByRole("tab");
    tabs[0].focus();
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(useClaudeChatStore.getState().activeTabId).toBe("tab-2");
    expect(document.activeElement).toBe(tabs[1]);

    fireEvent.keyDown(tabs[1], { key: "End" });
    expect(useClaudeChatStore.getState().activeTabId).toBe("tab-3");
    expect(document.activeElement).toBe(tabs[2]);

    fireEvent.keyDown(tabs[2], { key: "ArrowRight" });
    expect(useClaudeChatStore.getState().activeTabId).toBe("tab-1");
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(useClaudeChatStore.getState().activeTabId).toBe("tab-3");
    expect(document.activeElement).toBe(tabs[2]);

    fireEvent.keyDown(tabs[2], { key: "Home" });
    expect(useClaudeChatStore.getState().activeTabId).toBe("tab-1");
    expect(document.activeElement).toBe(tabs[0]);
  });
});
