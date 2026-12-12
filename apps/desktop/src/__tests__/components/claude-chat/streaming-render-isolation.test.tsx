import { Profiler } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { act, render } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as displayModule from "@/lib/chat-message-display";
import {
  CLAUDE_CODE_PROVIDER_ID,
  makeDefaultTabMeta,
  useClaudeChatStore,
  type ClaudeStreamMessage,
} from "@/stores/claude-chat-store";

const counts = vi.hoisted(() => ({
  drawer: 0,
  composer: 0,
  tabBar: 0,
  sessionSelector: 0,
  committedBubbleMarkdown: 0,
  streamBubbleMarkdown: 0,
}));

vi.mock("@/hooks/use-claude-events", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/use-claude-events")>();
  return {
    ...actual,
    useClaudeEvents: () => {
      counts.drawer += 1;
      return actual.useClaudeEvents();
    },
  };
});

vi.mock("@/components/claude-chat/chat-composer", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/claude-chat/chat-composer")
    >();
  return {
    ...actual,
    ChatComposer: (props: Record<string, unknown>) => (
      <Profiler
        id="ChatComposer"
        onRender={() => {
          counts.composer += 1;
        }}
      >
        <actual.ChatComposer {...props} />
      </Profiler>
    ),
  };
});

vi.mock("@/components/claude-chat/chat-tab-bar", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/claude-chat/chat-tab-bar")
    >();
  return {
    ...actual,
    ChatTabBar: (props: Record<string, unknown>) => (
      <Profiler
        id="ChatTabBar"
        onRender={() => {
          counts.tabBar += 1;
        }}
      >
        <actual.ChatTabBar {...props} />
      </Profiler>
    ),
  };
});

vi.mock("@/components/claude-chat/session-selector", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/claude-chat/session-selector")
    >();
  return {
    ...actual,
    SessionSelector: (props: Record<string, unknown>) => (
      <Profiler
        id="SessionSelector"
        onRender={() => {
          counts.sessionSelector += 1;
        }}
      >
        <actual.SessionSelector {...props} />
      </Profiler>
    ),
  };
});

vi.mock(
  "@/components/claude-chat/markdown-renderer",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/components/claude-chat/markdown-renderer")
      >();
    return {
      ...actual,
      MarkdownRenderer: (props: { content: string; className?: string }) => {
        if (props.content.includes("Committed answer")) {
          counts.committedBubbleMarkdown += 1;
        } else if (props.content.includes("chunk-")) {
          counts.streamBubbleMarkdown += 1;
        }
        return <actual.MarkdownRenderer {...props} />;
      },
    };
  },
);

import { ClaudeChatDrawer } from "@/components/claude-chat/claude-chat-drawer";

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

function seedStreamingDrawerStore(tabId = "tab-stream-iso") {
  const committed: ClaudeStreamMessage[] = [
    {
      type: "user",
      message: { content: [{ type: "text", text: "Earlier question" }] },
    },
    {
      type: "assistant",
      message: { content: [{ type: "text", text: "Committed answer #1" }] },
    },
    {
      type: "user",
      message: { content: [{ type: "text", text: "Stream me a reply" }] },
    },
  ];
  const meta = {
    ...makeDefaultTabMeta(tabId, "/project"),
    providerKey: CLAUDE_CODE_PROVIDER_ID,
    isStreaming: true,
    streamingStartedAt: Date.now(),
    streamingPhase: "chat" as const,
  };
  useClaudeChatStore.setState({
    tabOrder: [tabId],
    tabMetaById: { [tabId]: meta },
    committedMessagesByTabId: { [tabId]: committed },
    activeStreamByTabId: { [tabId]: null },
    activeTabId: tabId,
    activeProjectPath: "/project",
    messages: committed,
    isStreaming: true,
    streamingStartedAt: meta.streamingStartedAt,
    streamingPhase: "chat",
    error: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    sessionId: null,
    pendingAttachments: [],
    pendingInitialPrompt: null,
    _cancelledTabs: new Set(),
  });
}

describe("ClaudeChatDrawer streaming render isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    counts.drawer = 0;
    counts.composer = 0;
    counts.tabBar = 0;
    counts.sessionSelector = 0;
    counts.committedBubbleMarkdown = 0;
    counts.streamBubbleMarkdown = 0;
    seedStreamingDrawerStore();
  });

  afterEach(() => {
    useClaudeChatStore.getState()._clearStreamWatchdog("tab-stream-iso");
  });

  it("produces zero re-renders of drawer chrome, composer, tab bar, session selector, committed rows, and display builders across 50 deltas + 20 unchanged heartbeats", () => {
    const toolResultSpy = vi.spyOn(displayModule, "buildToolResultMap");
    const displayEntriesSpy = vi.spyOn(displayModule, "buildDisplayEntries");

    const { container } = render(
      <TooltipProvider>
        <ClaudeChatDrawer isDocked />
      </TooltipProvider>,
    );

    // Confirm initial mount rendered the committed row and ran display builders once.
    expect(counts.committedBubbleMarkdown).toBeGreaterThanOrEqual(1);
    expect(toolResultSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(displayEntriesSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    // Snapshot baseline counts after initial mount settles.
    const baseline = { ...counts };
    toolResultSpy.mockClear();
    displayEntriesSpy.mockClear();

    // Stream 50 streaming_delta chunks + 20 unchanged-phase _noteStreamActivity heartbeats.
    act(() => {
      const store = useClaudeChatStore.getState();
      for (let i = 0; i < 50; i++) {
        store._appendMessage("tab-stream-iso", {
          type: "assistant",
          subtype: "streaming_delta",
          message: { content: [{ type: "text", text: `chunk-${i} ` }] },
        });
        if (i < 20) {
          store._noteStreamActivity("tab-stream-iso", "chat");
        }
      }
    });

    // Zero re-renders for all non-stream chrome and committed rows.
    expect(counts.drawer - baseline.drawer).toBe(0);
    expect(counts.composer - baseline.composer).toBe(0);
    expect(counts.tabBar - baseline.tabBar).toBe(0);
    expect(counts.sessionSelector - baseline.sessionSelector).toBe(0);
    expect(
      counts.committedBubbleMarkdown - baseline.committedBubbleMarkdown,
    ).toBe(0);

    // Zero calls to buildToolResultMap / buildDisplayEntries during deltas.
    expect(toolResultSpy).toHaveBeenCalledTimes(0);
    expect(displayEntriesSpy).toHaveBeenCalledTimes(0);

    // ActiveStreamBubble rendered the accumulated streamed text.
    expect(
      counts.streamBubbleMarkdown - baseline.streamBubbleMarkdown,
    ).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain("chunk-0");
    expect(container.textContent).toContain("chunk-49");

    // Committing via streaming_final moves the message to committedMessagesByTabId
    // and runs buildToolResultMap + buildDisplayEntries exactly once.
    act(() => {
      useClaudeChatStore.getState()._appendMessage("tab-stream-iso", {
        type: "assistant",
        subtype: "streaming_final",
        message: {
          content: [{ type: "text", text: "Final committed answer" }],
        },
      });
    });

    expect(
      useClaudeChatStore.getState().activeStreamByTabId["tab-stream-iso"],
    ).toBeNull();
    expect(
      useClaudeChatStore.getState().committedMessagesByTabId["tab-stream-iso"],
    ).toHaveLength(4);
    expect(toolResultSpy).toHaveBeenCalledTimes(1);
    expect(displayEntriesSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Final committed answer");
  });
});
