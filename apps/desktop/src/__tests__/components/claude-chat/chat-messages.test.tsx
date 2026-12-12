import { act, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ChatMessages } from "@/components/claude-chat/chat-messages";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  CLAUDE_CODE_PROVIDER_ID,
  useClaudeChatStore,
  type TabState,
} from "@/stores/claude-chat-store";
import { useDocumentStore } from "@/stores/document-store";

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});

function makeTab(overrides: Partial<TabState> = {}): TabState {
  return {
    id: "tab-1",
    title: "Chat 1",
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
    ...overrides,
  };
}

function setChatState(overrides: Partial<TabState> = {}) {
  const tab = makeTab(overrides);
  useDocumentStore.setState({
    projectRoot: "/proj",
    files: [],
    folders: [],
    activeFileId: "",
  });
  useClaudeChatStore.setState({
    tabs: [tab],
    activeTabId: tab.id,
    activeProjectPath: "/proj",
    messages: tab.messages,
    sessionId: tab.sessionId,
    isStreaming: tab.isStreaming,
    streamingStartedAt: tab.streamingStartedAt,
    streamingPhase: tab.streamingPhase,
    error: tab.error,
    totalInputTokens: tab.totalInputTokens,
    totalOutputTokens: tab.totalOutputTokens,
    pendingAttachments: [],
    pendingComposerInput: null,
    pendingPinnedContextRemovalLabels: [],
    _cancelledTabs: new Set(),
  });
}

describe("ChatMessages ARIA live regions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
    setChatState();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the message viewport with role=log and polite additions live region", () => {
    render(
      <TooltipProvider>
        <ChatMessages />
      </TooltipProvider>,
    );

    const log = screen.getByRole("log", { name: "Conversation messages" });
    expect(log).toHaveAttribute("aria-live", "polite");
    expect(log).toHaveAttribute("aria-relevant", "additions");
  });

  it("renders StreamingIndicator phase label in a polite status region and marks elapsed seconds aria-hidden", () => {
    const startedAt = Date.now() - 2000;
    setChatState({
      isStreaming: true,
      streamingStartedAt: startedAt,
      streamingPhase: "thinking",
    });

    const { container } = render(
      <TooltipProvider>
        <ChatMessages />
      </TooltipProvider>,
    );

    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("aria-atomic", "true");
    expect(status.textContent?.trim().length).toBeGreaterThan(0);

    const elapsedSpan = container.querySelector('[aria-hidden="true"]');
    expect(elapsedSpan).not.toBeNull();
    expect(elapsedSpan?.textContent).toBe("2s");
    expect(status.contains(elapsedSpan)).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(elapsedSpan?.textContent).toBe("3s");
  });
});
