import type { ReactNode } from "react";
import { act, render } from "@testing-library/react";
import type { memo } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { REACT_MEMO_TYPE, renderCounts, instrumentComponent } = vi.hoisted(
  () => {
    const reactMemoType = Symbol.for("react.memo");
    const counts = {
      drawer: 0,
      composer: 0,
      tabBar: 0,
      sessionSelector: 0,
      messages: 0,
    };

    function instrument<T extends Record<string, unknown>>(
      mod: T,
      exportName: keyof T,
      counterKey: keyof typeof counts,
      memoFn: typeof memo,
    ) {
      const Original = mod[exportName] as unknown as {
        $$typeof?: symbol;
        type?: (props: Record<string, unknown>) => ReactNode;
      } & ((props: Record<string, unknown>) => ReactNode);

      if (Original && Original.$$typeof === reactMemoType && Original.type) {
        const Inner = Original.type;
        const Wrapped = memoFn(function InstrumentedMemo(
          props: Record<string, unknown>,
        ) {
          counts[counterKey] += 1;
          return Inner(props);
        });
        return { ...mod, [exportName]: Wrapped };
      }

      // If React.memo was removed from the component, intentionally do NOT wrap in
      // memo so parent re-renders show up in renderCounts and fail the regression test.
      const WrappedUnmemoized = function InstrumentedUnmemoized(
        props: Record<string, unknown>,
      ) {
        counts[counterKey] += 1;
        return Original(props);
      };
      return { ...mod, [exportName]: WrappedUnmemoized };
    }

    return {
      REACT_MEMO_TYPE: reactMemoType,
      renderCounts: counts,
      instrumentComponent: instrument,
    };
  },
);

vi.mock(
  "@/components/claude-chat/claude-chat-drawer",
  async (importOriginal) => {
    const [{ memo: reactMemo }, mod] = await Promise.all([
      import("react"),
      importOriginal<
        typeof import("@/components/claude-chat/claude-chat-drawer")
      >(),
    ]);
    return instrumentComponent(mod, "ClaudeChatDrawer", "drawer", reactMemo);
  },
);

vi.mock("@/components/claude-chat/chat-composer", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<typeof import("@/components/claude-chat/chat-composer")>(),
  ]);
  return instrumentComponent(mod, "ChatComposer", "composer", reactMemo);
});

vi.mock("@/components/claude-chat/chat-tab-bar", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<typeof import("@/components/claude-chat/chat-tab-bar")>(),
  ]);
  return instrumentComponent(mod, "ChatTabBar", "tabBar", reactMemo);
});

vi.mock("@/components/claude-chat/session-selector", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<
      typeof import("@/components/claude-chat/session-selector")
    >(),
  ]);
  return instrumentComponent(
    mod,
    "SessionSelector",
    "sessionSelector",
    reactMemo,
  );
});

vi.mock("@/components/claude-chat/chat-messages", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<typeof import("@/components/claude-chat/chat-messages")>(),
  ]);
  return instrumentComponent(mod, "ChatMessages", "messages", reactMemo);
});

import { ClaudeChatDrawer } from "@/components/claude-chat/claude-chat-drawer";
import { ChatComposer } from "@/components/claude-chat/chat-composer";
import { ChatMessages } from "@/components/claude-chat/chat-messages";
import { ChatTabBar } from "@/components/claude-chat/chat-tab-bar";
import { SessionSelector } from "@/components/claude-chat/session-selector";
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
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

function resetCounts() {
  renderCounts.drawer = 0;
  renderCounts.composer = 0;
  renderCounts.tabBar = 0;
  renderCounts.sessionSelector = 0;
  renderCounts.messages = 0;
}

function makeTab(id: string, overrides: Partial<TabState> = {}): TabState {
  return {
    id,
    title: "Streaming Tab",
    projectPath: "/proj",
    sessionId: "sess-1",
    providerKey: CLAUDE_CODE_PROVIDER_ID,
    sessionProviderKey: CLAUDE_CODE_PROVIDER_ID,
    messages: [
      {
        type: "user",
        message: { content: [{ type: "text", text: "Explain performance" }] },
      },
      {
        type: "assistant",
        subtype: "streaming_delta",
        message: { content: [{ type: "text", text: "Initial " }] },
      },
    ],
    isStreaming: true,
    streamingStartedAt: Date.now(),
    streamingPhase: "chat",
    error: null,
    totalInputTokens: 100,
    totalOutputTokens: 10,
    draft: { input: "", pinnedContexts: [] },
    ...overrides,
  };
}

describe("ClaudeChatDrawer streaming render stability", () => {
  beforeEach(() => {
    resetCounts();
    useDocumentStore.setState({
      projectRoot: "/proj",
      files: [],
      folders: [],
      activeFileId: "",
    });
    const tab1 = makeTab("tab-stream-1");
    const tab2 = makeTab("tab-stream-2", {
      title: "Background Tab",
      sessionId: "sess-2",
      isStreaming: true,
      streamingPhase: "thinking",
    });
    useClaudeChatStore.setState({
      tabs: [tab1, tab2],
      activeTabId: tab1.id,
      activeProjectPath: "/proj",
      messages: tab1.messages,
      sessionId: tab1.sessionId,
      isStreaming: tab1.isStreaming,
      streamingStartedAt: tab1.streamingStartedAt,
      streamingPhase: tab1.streamingPhase,
      error: null,
      totalInputTokens: tab1.totalInputTokens,
      totalOutputTokens: tab1.totalOutputTokens,
      pendingAttachments: [],
      pendingComposerInput: null,
      pendingPinnedContextRemovalLabels: [],
      _cancelledTabs: new Set(),
    });
  });

  afterEach(() => {
    useClaudeChatStore.getState()._clearStreamWatchdog("tab-stream-1");
    useClaudeChatStore.getState()._clearStreamWatchdog("tab-stream-2");
  });

  it("wraps ChatComposer, ChatMessages, ChatTabBar, and SessionSelector with React.memo", () => {
    expect((ChatComposer as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      REACT_MEMO_TYPE,
    );
    expect((ChatMessages as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      REACT_MEMO_TYPE,
    );
    expect((ChatTabBar as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      REACT_MEMO_TYPE,
    );
    expect((SessionSelector as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      REACT_MEMO_TYPE,
    );
  });

  it("records zero re-renders of ClaudeChatDrawer, ChatComposer, ChatTabBar, and SessionSelector across 50 streaming_delta chunks and 20 unchanged-phase heartbeats", () => {
    const { container } = render(
      <TooltipProvider>
        <ClaudeChatDrawer isDocked />
      </TooltipProvider>,
    );

    expect(renderCounts.drawer).toBeGreaterThan(0);
    expect(renderCounts.composer).toBeGreaterThan(0);
    expect(renderCounts.tabBar).toBeGreaterThan(0);
    expect(renderCounts.sessionSelector).toBeGreaterThan(0);

    // Reset counts after initial mount settles.
    resetCounts();

    const store = useClaudeChatStore.getState();

    act(() => {
      for (let i = 0; i < 50; i++) {
        store._noteStreamActivity("tab-stream-1", "chat");
        store._appendMessage("tab-stream-1", {
          type: "assistant",
          subtype: "streaming_delta",
          message: {
            content: [{ type: "text", text: `tok${i} ` }],
          },
        });
      }
      for (let i = 0; i < 20; i++) {
        store._noteStreamActivity("tab-stream-1", "chat");
      }
    });

    expect(renderCounts.drawer).toBe(0);
    expect(renderCounts.composer).toBe(0);
    expect(renderCounts.tabBar).toBe(0);
    expect(renderCounts.sessionSelector).toBe(0);
    // ChatMessages itself should render the streamed tokens.
    expect(renderCounts.messages).toBeGreaterThan(0);
    expect(container.textContent).toContain("tok49");
  });

  it("updates background TabButton when streamingPhase transitions without re-rendering ChatTabBar or ChatComposer", () => {
    const { container } = render(
      <TooltipProvider>
        <ClaudeChatDrawer isDocked />
      </TooltipProvider>,
    );

    resetCounts();

    act(() => {
      useClaudeChatStore.getState()._noteStreamActivity("tab-stream-2", "tool");
    });

    // TabButton for tab-stream-2 subscribes directly to its own phase;
    // ChatTabBar, ClaudeChatDrawer, ChatComposer, and SessionSelector do not re-render.
    expect(renderCounts.drawer).toBe(0);
    expect(renderCounts.composer).toBe(0);
    expect(renderCounts.tabBar).toBe(0);
    expect(renderCounts.sessionSelector).toBe(0);
    const bgTabBtn = container.querySelector('[data-tab-id="tab-stream-2"]');
    expect(bgTabBtn?.getAttribute("title")).toContain("Background Tab");
  });
});
