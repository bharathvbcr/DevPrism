import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_CODE_PROVIDER_ID,
  SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY,
  STREAM_STALLED_ERROR,
  STREAM_TOOL_IDLE_MS,
  loadSelectedProviderCredentialId,
  offsetToLineCol,
  useClaudeChatStore,
} from "@/stores/claude-chat-store";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useClaudeChatStore.setState({ selectedProviderCredentialId: null });
});

describe("offsetToLineCol", () => {
  it("returns line 1, col 1 for offset 0 on empty string", () => {
    expect(offsetToLineCol("", 0)).toEqual({ line: 1, col: 1 });
  });

  it("returns line 1, col 1 for offset 0 on non-empty string", () => {
    expect(offsetToLineCol("hello", 0)).toEqual({ line: 1, col: 1 });
  });

  it("returns correct col within a single line", () => {
    expect(offsetToLineCol("hello world", 5)).toEqual({ line: 1, col: 6 });
  });

  it("handles offset at end of single line", () => {
    expect(offsetToLineCol("hello", 5)).toEqual({ line: 1, col: 6 });
  });

  it("handles multiple lines correctly", () => {
    const content = "line1\nline2\nline3";
    // offset 6 is start of "line2"
    expect(offsetToLineCol(content, 6)).toEqual({ line: 2, col: 1 });
    // offset 11 is end of "line2" (the newline before line3)
    expect(offsetToLineCol(content, 11)).toEqual({ line: 2, col: 6 });
    // offset 12 is start of "line3"
    expect(offsetToLineCol(content, 12)).toEqual({ line: 3, col: 1 });
  });

  it("returns correct position at end of multi-line content", () => {
    const content = "ab\ncd\nef";
    expect(offsetToLineCol(content, 8)).toEqual({ line: 3, col: 3 });
  });

  it("handles content with only newlines", () => {
    expect(offsetToLineCol("\n\n", 1)).toEqual({ line: 2, col: 1 });
    expect(offsetToLineCol("\n\n", 2)).toEqual({ line: 3, col: 1 });
  });
});

describe("provider selection persistence", () => {
  it("persists Claude Code as an explicit provider selection", () => {
    useClaudeChatStore
      .getState()
      .setSelectedProviderCredentialId(CLAUDE_CODE_PROVIDER_ID);

    expect(
      sessionStorage.getItem(SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY),
    ).toBe(CLAUDE_CODE_PROVIDER_ID);
    expect(
      localStorage.getItem(SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY),
    ).toBeNull();
    expect(loadSelectedProviderCredentialId()).toBe(CLAUDE_CODE_PROVIDER_ID);
  });

  it("persists and clears OpenAI-compatible provider selections", () => {
    useClaudeChatStore.getState().setSelectedProviderCredentialId("qwen");

    expect(
      sessionStorage.getItem(SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY),
    ).toBe("qwen");
    expect(
      localStorage.getItem(SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY),
    ).toBeNull();

    useClaudeChatStore.getState().setSelectedProviderCredentialId(null);

    expect(
      sessionStorage.getItem(SELECTED_PROVIDER_CREDENTIAL_STORAGE_KEY),
    ).toBeNull();
    expect(loadSelectedProviderCredentialId()).toBeNull();
  });

  it("keeps provider selections isolated between chat tabs", () => {
    const store = useClaudeChatStore.getState();
    const firstTabId = store.activeTabId;

    store.setSelectedProviderCredentialId("qwen");
    const secondTabId = store.createTab();
    useClaudeChatStore.getState().setSelectedProviderCredentialId("gemini");

    expect(useClaudeChatStore.getState().selectedProviderCredentialId).toBe(
      "gemini",
    );

    useClaudeChatStore.getState().setActiveTab(firstTabId);
    expect(useClaudeChatStore.getState().selectedProviderCredentialId).toBe(
      "qwen",
    );

    useClaudeChatStore.getState().setActiveTab(secondTabId);
    expect(useClaudeChatStore.getState().selectedProviderCredentialId).toBe(
      "gemini",
    );
  });
});

describe("project-scoped chat state", () => {
  it("resets tabs for a new project without clearing a pending initial prompt", () => {
    useClaudeChatStore.setState((state) => {
      const baseTab = state.tabs[0];
      const message = {
        type: "user" as const,
        message: { content: [{ type: "text" as const, text: "old project" }] },
      };

      return {
        pendingInitialPrompt: "build this project",
        pendingAttachments: [
          {
            label: "old attachment",
            filePath: "/project-a/old.png",
            selectedText: "old",
          },
        ],
        pendingPinnedContextRemovalLabels: ["@old.tex"],
        activeProjectPath: "/project-a",
        activeTabId: "tab-project-a",
        sessionId: "session-project-a",
        messages: [message],
        tabs: [
          {
            ...baseTab,
            id: "tab-project-a",
            title: "Old project chat",
            projectPath: "/project-a",
            sessionId: "session-project-a",
            messages: [message],
          },
        ],
      };
    });

    useClaudeChatStore.getState().resetForProject("/project-b");

    const state = useClaudeChatStore.getState();
    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    expect(state.activeProjectPath).toBe("/project-b");
    expect(activeTab?.projectPath).toBe("/project-b");
    expect(state.sessionId).toBeNull();
    expect(state.messages).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.pendingPinnedContextRemovalLabels).toEqual([]);
    expect(state.pendingInitialPrompt).toBe("build this project");
  });
});

describe("pinned context removal requests", () => {
  it("queues and consumes pinned context labels to remove", () => {
    const chat = useClaudeChatStore.getState();

    chat.requestPinnedContextRemoval(["@main.tex:1:1-1:5"]);
    chat.requestPinnedContextRemoval(["@main.tex:2:1-2:5"]);

    expect(
      useClaudeChatStore.getState().pendingPinnedContextRemovalLabels,
    ).toEqual(["@main.tex:1:1-1:5", "@main.tex:2:1-2:5"]);

    expect(
      useClaudeChatStore.getState().consumePendingPinnedContextRemovals(),
    ).toEqual(["@main.tex:1:1-1:5", "@main.tex:2:1-2:5"]);
    expect(
      useClaudeChatStore.getState().pendingPinnedContextRemovalLabels,
    ).toEqual([]);
  });
});

describe("queued guidance", () => {
  it("queues and consumes guidance for the active tab", () => {
    const chat = useClaudeChatStore.getState();
    const tabId = chat.activeTabId;

    chat.clearQueuedGuidance(tabId);
    chat.queueGuidance(tabId, "please focus on the API key deletion flow", {
      label: "@main.tex:1:1-1:8",
      filePath: "main.tex",
      selectedText: "selected",
    });

    expect(
      useClaudeChatStore.getState().tabs.find((tab) => tab.id === tabId)
        ?.queuedGuidance,
    ).toHaveLength(1);

    const queued = useClaudeChatStore.getState().consumeQueuedGuidance(tabId);
    expect(queued?.prompt).toBe("please focus on the API key deletion flow");
    expect(queued?.contextOverride?.filePath).toBe("main.tex");
    expect(
      useClaudeChatStore.getState().tabs.find((tab) => tab.id === tabId)
        ?.queuedGuidance,
    ).toHaveLength(0);
  });

  it("can remove and consume a specific queued guidance item", () => {
    const chat = useClaudeChatStore.getState();
    const tabId = chat.activeTabId;

    chat.clearQueuedGuidance(tabId);
    chat.queueGuidance(tabId, "first");
    chat.queueGuidance(tabId, "second");
    chat.queueGuidance(tabId, "third");

    const queue = useClaudeChatStore
      .getState()
      .tabs.find((tab) => tab.id === tabId)?.queuedGuidance;
    expect(queue?.map((item) => item.prompt)).toEqual([
      "first",
      "second",
      "third",
    ]);

    chat.removeQueuedGuidance(tabId, queue![1].id);
    expect(
      useClaudeChatStore
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.queuedGuidance?.map((item) => item.prompt),
    ).toEqual(["first", "third"]);

    const thirdId = useClaudeChatStore
      .getState()
      .tabs.find((tab) => tab.id === tabId)?.queuedGuidance?.[1].id;
    const selected = chat.consumeQueuedGuidance(tabId, thirdId);
    expect(selected?.prompt).toBe("third");
    expect(
      useClaudeChatStore
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.queuedGuidance?.map((item) => item.prompt),
    ).toEqual(["first"]);
  });

  it("marks multiple queued guidance items as displayed in chat", () => {
    const chat = useClaudeChatStore.getState();
    const tabId = chat.activeTabId;

    chat.clearQueuedGuidance(tabId);
    chat.queueGuidance(tabId, "first");
    chat.queueGuidance(tabId, "second");
    chat.queueGuidance(tabId, "third");

    const queue = useClaudeChatStore
      .getState()
      .tabs.find((tab) => tab.id === tabId)?.queuedGuidance;
    const secondId = queue?.[1].id;
    const thirdId = queue?.[2].id;

    expect(
      useClaudeChatStore
        .getState()
        .displayQueuedGuidanceInChat(tabId, secondId),
    ).toBe(secondId);
    expect(
      useClaudeChatStore.getState().displayQueuedGuidanceInChat(tabId, thirdId),
    ).toBe(thirdId);

    expect(
      useClaudeChatStore
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.queuedGuidance?.map((item) => ({
          prompt: item.prompt,
          displayedInChat: item.displayedInChat ?? false,
        })),
    ).toEqual([
      { prompt: "first", displayedInChat: false },
      { prompt: "second", displayedInChat: true },
      { prompt: "third", displayedInChat: true },
    ]);
  });

  it("consumes displayed guidance before ordinary queued guidance", () => {
    const chat = useClaudeChatStore.getState();
    const tabId = chat.activeTabId;

    chat.clearQueuedGuidance(tabId);
    chat.queueGuidance(tabId, "first");
    chat.queueGuidance(tabId, "second");

    const secondId = useClaudeChatStore
      .getState()
      .tabs.find((tab) => tab.id === tabId)?.queuedGuidance?.[1].id;
    useClaudeChatStore.getState().displayQueuedGuidanceInChat(tabId, secondId);

    const selected = chat.consumeQueuedGuidance(tabId);
    expect(selected?.prompt).toBe("second");
    expect(
      useClaudeChatStore
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.queuedGuidance?.map((item) => item.prompt),
    ).toEqual(["first"]);
  });
});

describe("stream idle watchdog", () => {
  const STREAM_BOOTSTRAP_MS = 300_000;
  const STREAM_IDLE_MS = 180_000;

  function seedStreamingTab(messages = useClaudeChatStore.getState().messages) {
    useClaudeChatStore.setState({
      isStreaming: true,
      tabs: [
        {
          id: "tab-wd",
          title: "Chat",
          projectPath: "/p",
          sessionId: null,
          providerKey: CLAUDE_CODE_PROVIDER_ID,
          sessionProviderKey: null,
          messages,
          isStreaming: true,
          streamingStartedAt: 0,
          streamingPhase: null,
          error: null,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          draft: { input: "", pinnedContexts: [] },
        },
      ],
      activeTabId: "tab-wd",
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    seedStreamingTab();
  });
  afterEach(() => {
    useClaudeChatStore.getState()._clearStreamWatchdog("tab-wd");
    vi.useRealTimers();
  });

  const tab = () =>
    useClaudeChatStore.getState().tabs.find((t) => t.id === "tab-wd");

  it("recovers a silent streaming tab after the idle timeout", () => {
    const store = useClaudeChatStore.getState();
    store._beginStreamWatchdog("tab-wd");
    store._noteStreamActivity("tab-wd");
    vi.advanceTimersByTime(STREAM_IDLE_MS + 1);
    expect(tab()?.isStreaming).toBe(false);
    expect(tab()?.error).toBe(STREAM_STALLED_ERROR);
  });

  it("uses the longer bootstrap timeout before the first event", () => {
    const store = useClaudeChatStore.getState();
    store._beginStreamWatchdog("tab-wd");
    vi.advanceTimersByTime(STREAM_IDLE_MS + 1);
    expect(tab()?.isStreaming).toBe(true);
    vi.advanceTimersByTime(STREAM_BOOTSTRAP_MS - STREAM_IDLE_MS);
    expect(tab()?.isStreaming).toBe(false);
    expect(tab()?.error).toBe(STREAM_STALLED_ERROR);
  });

  it("does not fire once cleared", () => {
    const store = useClaudeChatStore.getState();
    store._beginStreamWatchdog("tab-wd");
    store._clearStreamWatchdog("tab-wd");
    vi.advanceTimersByTime(STREAM_BOOTSTRAP_MS + 1);
    expect(tab()?.isStreaming).toBe(true);
  });

  it("re-arming resets the countdown so an active stream never trips", () => {
    const store = useClaudeChatStore.getState();
    store._beginStreamWatchdog("tab-wd");
    store._noteStreamActivity("tab-wd");
    vi.advanceTimersByTime(STREAM_IDLE_MS - 1000);
    store._noteStreamActivity("tab-wd");
    vi.advanceTimersByTime(STREAM_IDLE_MS - 1000);
    expect(tab()?.isStreaming).toBe(true);
  });

  it("reconciles dangling tool spinners when a stall is recovered", () => {
    seedStreamingTab([
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tool-1",
              name: "Bash",
              input: { command: "sleep 999" },
            },
          ],
        },
      },
    ]);
    const store = useClaudeChatStore.getState();
    store._stopStreaming("tab-wd", {
      error: STREAM_STALLED_ERROR,
      reconcileTools: true,
    });
    const results = tab()?.messages.flatMap(
      (msg) => msg.message?.content ?? [],
    );
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_result",
          tool_use_id: "tool-1",
          content: "(cancelled)",
          is_error: true,
        }),
      ]),
    );
    expect(tab()?.isStreaming).toBe(false);
  });

  it("uses a longer idle timeout while tool_use blocks are pending", () => {
    seedStreamingTab([
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tool-1",
              name: "Bash",
              input: { command: "sleep 999" },
            },
          ],
        },
      },
    ]);
    const store = useClaudeChatStore.getState();
    store._beginStreamWatchdog("tab-wd");
    store._noteStreamActivity("tab-wd");
    vi.advanceTimersByTime(STREAM_IDLE_MS + 1);
    expect(tab()?.isStreaming).toBe(true);
    vi.advanceTimersByTime(STREAM_TOOL_IDLE_MS - STREAM_IDLE_MS);
    expect(tab()?.isStreaming).toBe(false);
    expect(tab()?.error).toBe(STREAM_STALLED_ERROR);
  });

  it("records heartbeat phase on the streaming tab", () => {
    const store = useClaudeChatStore.getState();
    store._noteStreamActivity("tab-wd", "tool");
    expect(tab()?.streamingPhase).toBe("tool");
  });

  it("records thinking phase on the streaming tab", () => {
    const store = useClaudeChatStore.getState();
    store._noteStreamActivity("tab-wd", "thinking");
    expect(tab()?.streamingPhase).toBe("thinking");
  });

  it("stays non-streaming after stall recovery (stale complete guard)", () => {
    const store = useClaudeChatStore.getState();
    store._stopStreaming("tab-wd", {
      error: STREAM_STALLED_ERROR,
      reconcileTools: true,
    });
    expect(tab()?.isStreaming).toBe(false);
    // handleComplete early-returns when isStreaming is already false.
    store._setStreaming("tab-wd", false);
    expect(tab()?.isStreaming).toBe(false);
    expect(tab()?.error).toBe(STREAM_STALLED_ERROR);
  });

  it("restores composer draft when a stream fails with an empty draft", () => {
    seedStreamingTab([
      {
        type: "user",
        message: { content: [{ type: "text", text: "fix typos" }] },
      },
    ]);
    const store = useClaudeChatStore.getState();
    store._stopStreaming("tab-wd", {
      error: STREAM_STALLED_ERROR,
      reconcileTools: true,
    });
    expect(tab()?.draft.input).toBe("fix typos");
    expect(useClaudeChatStore.getState().pendingComposerInput).toBe(
      "fix typos",
    );
  });

  it("records prep phase during pre-invoke work", () => {
    const store = useClaudeChatStore.getState();
    store._noteStreamActivity("tab-wd", "prep");
    expect(tab()?.streamingPhase).toBe("prep");
  });

  it("does not replace state.tabs when _noteStreamActivity receives an unchanged phase", () => {
    const store = useClaudeChatStore.getState();
    store._noteStreamActivity("tab-wd", "thinking");
    expect(tab()?.streamingPhase).toBe("thinking");

    const tabsBefore = useClaudeChatStore.getState().tabs;
    store._noteStreamActivity("tab-wd", "thinking");
    expect(useClaudeChatStore.getState().tabs).toBe(tabsBefore);

    // Calling without phase also leaves state.tabs intact.
    store._noteStreamActivity("tab-wd");
    expect(useClaudeChatStore.getState().tabs).toBe(tabsBefore);

    // Transitioning to a new phase updates streamingPhase and replaces state.tabs.
    store._noteStreamActivity("tab-wd", "tool");
    expect(useClaudeChatStore.getState().tabs).not.toBe(tabsBefore);
    expect(tab()?.streamingPhase).toBe("tool");
  });

  it("deadline-based watchdog reuses its timer across streaming chunks and reschedules accurately", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      const store = useClaudeChatStore.getState();
      store._beginStreamWatchdog("tab-wd");
      // First activity transitions bootstrap (300s) -> idle (180s).
      store._noteStreamActivity("tab-wd", "chat");

      const setsAfterFirstIdle = setTimeoutSpy.mock.calls.length;
      const clearsAfterFirstIdle = clearTimeoutSpy.mock.calls.length;

      // Dispatch 50 streaming deltas over 50 seconds: timer must NOT be
      // cancelled and recreated per chunk.
      for (let i = 0; i < 50; i++) {
        vi.advanceTimersByTime(1_000);
        store._noteStreamActivity("tab-wd", "chat");
        store._appendMessage("tab-wd", {
          type: "assistant",
          subtype: "streaming_delta",
          message: { content: [{ type: "text", text: `chunk-${i} ` }] },
        });
      }

      expect(setTimeoutSpy.mock.calls.length).toBe(setsAfterFirstIdle);
      expect(clearTimeoutSpy.mock.calls.length).toBe(clearsAfterFirstIdle);

      // Last activity was at t = 50_000. Initial idle timer fires at t = 180_000
      // and must reschedule for the remaining 50_000 ms (until t = 230_000).
      vi.advanceTimersByTime(STREAM_IDLE_MS - 50_000);
      expect(tab()?.isStreaming).toBe(true);

      vi.advanceTimersByTime(49_999);
      expect(tab()?.isStreaming).toBe(true);

      vi.advanceTimersByTime(2);
      expect(tab()?.isStreaming).toBe(false);
      expect(tab()?.error).toBe(STREAM_STALLED_ERROR);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it("tracks pending tool_use blocks incrementally via _appendMessage and reconciles on timeout", () => {
    const store = useClaudeChatStore.getState();
    store._beginStreamWatchdog("tab-wd");
    store._noteStreamActivity("tab-wd", "chat");

    // Append a tool_use block incrementally.
    store._appendMessage("tab-wd", {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "inc-tool-1",
            name: "Bash",
            input: { command: "long-job" },
          },
        ],
      },
    });
    store._noteStreamActivity("tab-wd", "tool");

    // Past STREAM_IDLE_MS, tab must stay streaming because inc-tool-1 is pending.
    vi.advanceTimersByTime(STREAM_IDLE_MS + 1);
    expect(tab()?.isStreaming).toBe(true);

    // Complete inc-tool-1 via tool_result -> pending set drops to 0.
    store._appendMessage("tab-wd", {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "inc-tool-1",
            content: "ok",
          },
        ],
      },
    });
    store._noteStreamActivity("tab-wd", "chat");

    // Now the shorter STREAM_IDLE_MS applies again.
    vi.advanceTimersByTime(STREAM_IDLE_MS + 1);
    expect(tab()?.isStreaming).toBe(false);
    expect(tab()?.error).toBe(STREAM_STALLED_ERROR);
  });

  it("keeps _noteStreamActivity O(1) as transcript length grows from 20 to 500 messages", () => {
    const buildTranscript = (count: number) => {
      const msgs = [];
      for (let i = 0; i < count; i++) {
        msgs.push({
          type: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
          message: { content: [{ type: "text" as const, text: `msg ${i}` }] },
        });
      }
      return msgs;
    };

    const measure = (count: number) => {
      seedStreamingTab(buildTranscript(count));
      const store = useClaudeChatStore.getState();
      store._beginStreamWatchdog("tab-wd");
      store._noteStreamActivity("tab-wd", "chat");
      const start = performance.now();
      for (let i = 0; i < 200; i++) {
        store._noteStreamActivity("tab-wd", "chat");
      }
      return performance.now() - start;
    };

    const smallMs = measure(20);
    const largeMs = measure(500);
    // O(1) per-delta activity tracking should remain well within budget even at 500 messages.
    expect(largeMs).toBeLessThan(Math.max(smallMs * 10, 50));
  });
});
