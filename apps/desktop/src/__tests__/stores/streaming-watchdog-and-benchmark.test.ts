import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  buildDisplayEntries,
  buildToolResultMap,
} from "@/lib/chat-message-display";
import {
  CLAUDE_CODE_PROVIDER_ID,
  makeDefaultTabMeta,
  STREAM_BOOTSTRAP_MS,
  STREAM_IDLE_MS,
  STREAM_STALLED_ERROR,
  STREAM_TOOL_IDLE_MS,
  useClaudeChatStore,
  type ClaudeStreamMessage,
} from "@/stores/claude-chat-store";

function seedTab(
  tabId: string,
  committed: ClaudeStreamMessage[] = [],
  metaOverrides: Partial<ReturnType<typeof makeDefaultTabMeta>> = {},
) {
  const meta = {
    ...makeDefaultTabMeta(tabId, "/project"),
    providerKey: CLAUDE_CODE_PROVIDER_ID,
    ...metaOverrides,
  };
  useClaudeChatStore.setState({
    tabOrder: [tabId],
    tabMetaById: { [tabId]: meta },
    committedMessagesByTabId: { [tabId]: committed },
    activeStreamByTabId: { [tabId]: null },
    activeTabId: tabId,
    activeProjectPath: "/project",
    messages: committed,
    isStreaming: meta.isStreaming,
    streamingStartedAt: meta.streamingStartedAt,
    streamingPhase: meta.streamingPhase,
    error: meta.error,
    totalInputTokens: meta.totalInputTokens,
    totalOutputTokens: meta.totalOutputTokens,
    sessionId: meta.sessionId,
    _cancelledTabs: new Set(),
  });
}

describe("deadline-based stream watchdog and incremental pending-tool tracking", () => {
  const tabId = "tab-wd-deadline";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue(null);
    seedTab(tabId, [], {
      isStreaming: true,
      streamingStartedAt: Date.now(),
      streamingPhase: "prep",
    });
  });

  afterEach(() => {
    useClaudeChatStore.getState()._clearStreamWatchdog(tabId);
    vi.useRealTimers();
  });

  it("fires at STREAM_BOOTSTRAP_MS when no activity arrives", () => {
    useClaudeChatStore.getState()._beginStreamWatchdog(tabId);

    vi.advanceTimersByTime(STREAM_BOOTSTRAP_MS - 1);
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.isStreaming).toBe(
      true,
    );

    vi.advanceTimersByTime(1);
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.isStreaming).toBe(
      false,
    );
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.error).toBe(
      STREAM_STALLED_ERROR,
    );
  });

  it("fires at STREAM_IDLE_MS after streaming activity without per-chunk setTimeout churn", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");

    // Initial activity arms the idle deadline timer once.
    useClaudeChatStore.getState()._noteStreamActivity(tabId, "chat");
    const armedCalls = setTimeoutSpy.mock.calls.length;
    const clearedCalls = clearTimeoutSpy.mock.calls.length;
    expect(armedCalls).toBe(1);

    // 50 rapid delta heartbeats spread over 500ms should NOT reset setTimeout per chunk.
    for (let i = 0; i < 50; i++) {
      vi.advanceTimersByTime(10);
      useClaudeChatStore.getState()._noteStreamActivity(tabId, "chat");
    }
    expect(setTimeoutSpy.mock.calls.length).toBe(armedCalls);
    expect(clearTimeoutSpy.mock.calls.length).toBe(clearedCalls);

    // When the original timer fires at STREAM_IDLE_MS, it reschedules once for
    // the remaining 500ms because the deadline moved forward during the burst.
    vi.advanceTimersByTime(STREAM_IDLE_MS - 500);
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.isStreaming).toBe(
      true,
    );
    expect(setTimeoutSpy.mock.calls.length).toBe(armedCalls + 1);

    // Advancing the remaining 500ms trips the watchdog cleanly.
    vi.advanceTimersByTime(499);
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.isStreaming).toBe(
      true,
    );
    vi.advanceTimersByTime(1);
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.isStreaming).toBe(
      false,
    );
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.error).toBe(
      STREAM_STALLED_ERROR,
    );
  });

  it("extends timeout to STREAM_TOOL_IDLE_MS while a tool_use is pending and reconciles it on stall without scanning committedMessages per chunk", () => {
    // Append a tool_use message via _appendMessage so the pending-tool set tracks it in O(1).
    useClaudeChatStore.getState()._appendMessage(tabId, {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: { cmd: "ls" },
          },
        ],
      },
    });

    // Spy on array indexing / iteration of committedMessagesByTabId[tabId] during rapid heartbeats.
    const committed =
      useClaudeChatStore.getState().committedMessagesByTabId[tabId];
    let arrayLengthReads = 0;
    const trackedCommitted = new Proxy(committed, {
      get(target, prop, receiver) {
        if (prop === "length") arrayLengthReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    useClaudeChatStore.setState((s) => ({
      committedMessagesByTabId: {
        ...s.committedMessagesByTabId,
        [tabId]: trackedCommitted,
      },
    }));

    // First heartbeat syncs once if the reference changed, then subsequent 49 heartbeats do 0 scans.
    useClaudeChatStore.getState()._noteStreamActivity(tabId, "tool");
    const readsAfterFirst = arrayLengthReads;
    for (let i = 0; i < 49; i++) {
      useClaudeChatStore.getState()._noteStreamActivity(tabId, "tool");
    }
    expect(arrayLengthReads - readsAfterFirst).toBe(0);

    // Still streaming past STREAM_IDLE_MS because tool-1 is pending.
    vi.advanceTimersByTime(STREAM_IDLE_MS + 1_000);
    expect(useClaudeChatStore.getState().tabMetaById[tabId]?.isStreaming).toBe(
      true,
    );

    // Trips at STREAM_TOOL_IDLE_MS and synthesizes a reconciliation tool_result for tool-1.
    vi.advanceTimersByTime(STREAM_TOOL_IDLE_MS - STREAM_IDLE_MS - 1_000);
    const state = useClaudeChatStore.getState();
    expect(state.tabMetaById[tabId]?.isStreaming).toBe(false);
    expect(state.tabMetaById[tabId]?.error).toBe(STREAM_STALLED_ERROR);

    const msgs = state.committedMessagesByTabId[tabId] ?? [];
    const reconciled = msgs.find(
      (m) =>
        Array.isArray(m.message?.content) &&
        m.message.content.some(
          (b) => b.type === "tool_result" && b.tool_use_id === "tool-1",
        ),
    );
    expect(reconciled).toBeDefined();
  });
});

describe("streaming buffer O(1) benchmark (AFTER)", () => {
  it("keeps tabMetaById, committedMessagesByTabId, and display rescans at zero across M=10, 100, 500", () => {
    for (const turns of [10, 100, 500]) {
      const committed: ClaudeStreamMessage[] = [];
      for (let i = 0; i < turns; i++) {
        committed.push(
          {
            type: "user",
            message: { content: [{ type: "text", text: `Prompt ${i}` }] },
          },
          {
            type: "assistant",
            message: {
              content: [
                { type: "text", text: `Answer ${i}` },
                {
                  type: "tool_use",
                  id: `tool-${i}`,
                  name: "Read",
                  input: { file_path: "main.tex" },
                },
              ],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: `tool-${i}`,
                  content: "ok",
                },
              ],
            },
          },
        );
      }

      const tabId = `bench-${turns}`;
      seedTab(tabId, committed, {
        isStreaming: true,
        streamingStartedAt: Date.now(),
        streamingPhase: "chat",
      });
      // Establish active stream state before measuring the 100-delta hot loop.
      useClaudeChatStore.getState()._noteStreamActivity(tabId, "chat");

      let tabMetaReplacements = 0;
      let committedReplacements = 0;
      let displayRescans = 0;
      let prevTabMeta = useClaudeChatStore.getState().tabMetaById;
      let prevCommitted =
        useClaudeChatStore.getState().committedMessagesByTabId;

      const unsub = useClaudeChatStore.subscribe((state) => {
        if (state.tabMetaById !== prevTabMeta) {
          tabMetaReplacements += 1;
          prevTabMeta = state.tabMetaById;
        }
        if (state.committedMessagesByTabId !== prevCommitted) {
          committedReplacements += 1;
          prevCommitted = state.committedMessagesByTabId;
          const msgs = state.committedMessagesByTabId[tabId] ?? [];
          buildToolResultMap(msgs);
          buildDisplayEntries(msgs);
          displayRescans += 1;
        }
      });

      const start = performance.now();
      for (let i = 0; i < 100; i++) {
        useClaudeChatStore.getState()._appendMessage(tabId, {
          type: "assistant",
          subtype: "streaming_delta",
          message: { content: [{ type: "text", text: `chunk-${i} ` }] },
        });
        useClaudeChatStore.getState()._noteStreamActivity(tabId, "chat");
      }
      const elapsedMs = performance.now() - start;
      unsub();
      useClaudeChatStore.getState()._clearStreamWatchdog(tabId);

      console.log(
        `AFTER M=${turns} (${committed.length} msgs): total=${elapsedMs.toFixed(2)}ms (${(elapsedMs / 100).toFixed(3)}ms/delta), tabMetaReplacements=${tabMetaReplacements}, committedReplacements=${committedReplacements}, displayRescans=${displayRescans}`,
      );

      expect(tabMetaReplacements).toBe(0);
      expect(committedReplacements).toBe(0);
      expect(displayRescans).toBe(0);
    }
  });
});
