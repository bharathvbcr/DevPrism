import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  CHAT_DRAWER_FOCUS_COMPOSER_EVENT,
  openChatDrawer,
} from "@/lib/chat-drawer-events";
import {
  areClaudeEventsReady,
  waitForClaudeEventsReady,
} from "@/hooks/use-claude-events";
import {
  CLAUDE_CODE_PROVIDER_ID,
  useClaudeChatStore,
  type TabState,
} from "@/stores/claude-chat-store";
import { useDocumentStore } from "@/stores/document-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useSettingsStore } from "@/stores/settings-store";
import { TooltipProvider } from "@/components/ui/tooltip";

let latestLayoutControls: {
  codeVisible: boolean;
  pdfVisible: boolean;
  sidebarVisible: boolean;
  setCodeVisible: (v: boolean) => void;
  setPdfVisible: (v: boolean) => void;
  setSidebarVisible: (v: boolean) => void;
} | null = null;

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("1.4.0"),
}));

vi.mock("react-resizable-panels", () => {
  const PanelGroup = ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => (
    <div data-testid="panel-group" className={className}>
      {children}
    </div>
  );

  const Panel = React.forwardRef(
    (
      {
        children,
        className,
        id,
      }: {
        children: React.ReactNode;
        className?: string;
        id?: string;
      },
      _ref,
    ) => (
      <div data-panel-id={id} className={className}>
        {children}
      </div>
    ),
  );
  Panel.displayName = "MockPanel";

  const PanelResizeHandle = ({
    children,
    className,
    "aria-label": ariaLabel,
  }: {
    children?: React.ReactNode;
    className?: string;
    "aria-label"?: string;
  }) => (
    <div role="separator" aria-label={ariaLabel} className={className}>
      {children}
    </div>
  );

  return { Panel, PanelGroup, PanelResizeHandle };
});

vi.mock("@/components/workspace/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/workspace/sidebar")>()),
  Sidebar: ({
    layoutControls,
  }: {
    layoutControls: typeof latestLayoutControls;
  }) => {
    latestLayoutControls = layoutControls;
    return <div data-testid="mock-sidebar" />;
  },
}));
vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="mock-editor-tabs" />,
}));
vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => <div data-testid="mock-latex-editor" />,
}));
vi.mock("@/components/workspace/editor/rich/rich-latex-editor", () => ({
  RichLatexEditor: () => <div data-testid="mock-rich-editor" />,
}));
vi.mock("@/components/workspace/problems-dock", () => ({
  ProblemsDock: () => null,
}));
vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => <div data-testid="mock-preview" />,
}));
vi.mock("@/components/command-palette", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/command-palette")>()),
  CommandPalette: () => null,
}));
vi.mock("@/components/workspace/workspace-banner-bar", () => ({
  WorkspaceBannerBar: () => null,
}));
vi.mock("@/hooks/use-compile-request", () => ({
  useCompileRequest: () => {},
}));
vi.mock("@/lib/ai-assist", () => ({
  aiComplete: vi.fn(),
  aiEmbed: vi.fn(),
  canUseAiAssist: () => false,
}));
vi.mock("@/stores/history-store", () => ({
  useHistoryStore: {
    getState: () => ({
      init: vi.fn(() => Promise.resolve()),
      loadSnapshots: vi.fn(() => Promise.resolve()),
      createSnapshot: vi.fn(() => Promise.resolve()),
      stopReview: vi.fn(),
    }),
  },
}));
vi.mock("@/components/claude-chat/chat-messages", () => ({
  ChatMessages: () => {
    const messages = useClaudeChatStore((s) => s.messages);
    return (
      <div data-testid="mock-chat-messages">
        {messages
          .map((m) =>
            (m.message?.content ?? [])
              .map((b) => ("text" in b ? b.text : ""))
              .join(""),
          )
          .join("|")}
      </div>
    );
  },
}));
vi.mock("@/components/claude-chat/chat-composer", () => ({
  ChatComposer: ({ isOpen }: { isOpen: boolean }) => (
    <div data-testid="mock-chat-composer" data-open={String(isOpen)}>
      <textarea aria-label="Chat composer input" />
    </div>
  ),
}));
vi.mock("@/components/claude-chat/session-selector", () => ({
  SessionSelector: () => <div data-testid="mock-session-selector" />,
}));

import { WorkspaceLayout } from "@/components/workspace/workspace-layout";

function makeTab(id: string, overrides: Partial<TabState> = {}): TabState {
  return {
    id,
    title: "Chat 1",
    projectPath: "/proj",
    sessionId: "sess-1",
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

describe("Docked Assistant decoupled listeners, controls, and resize handles", () => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const unlistenSpies = new Map<string, ReturnType<typeof vi.fn>>();

  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    unlistenSpies.clear();
    latestLayoutControls = null;
    localStorage.clear();

    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const unlisten = vi.fn();
      listeners.set(event, cb as (event: { payload: unknown }) => void);
      unlistenSpies.set(event, unlisten);
      return unlisten;
    });
    vi.mocked(invoke).mockImplementation(async () => null);

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/proj",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/proj/main.tex",
          type: "tex",
          content: "\\documentclass{article}\\begin{document}Hi\\end{document}",
          isDirty: false,
        },
      ],
      folders: [],
      activeFileId: "main.tex",
      compileError: null,
      isCompiling: false,
      pendingRecompile: false,
    });
    usePreviewStore.setState({ visible: true });
    useSettingsStore.getState().setAgentBackend("claude-code");

    const tab = makeTab("tab-1");
    useClaudeChatStore.setState({
      tabs: [tab],
      activeTabId: tab.id,
      activeProjectPath: "/proj",
      messages: tab.messages,
      sessionId: tab.sessionId,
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
    });
  });

  afterEach(() => {
    for (const tab of useClaudeChatStore.getState().tabs) {
      useClaudeChatStore.getState()._clearStreamWatchdog(tab.id);
    }
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps stream listeners alive when docked Assistant closes mid-stream, preserves chunks, and clears streaming indicator on completion", async () => {
    const streamingTab = makeTab("tab-1", {
      isStreaming: true,
      streamingStartedAt: Date.now(),
      streamingPhase: "chat",
    });
    useClaudeChatStore.setState({
      tabs: [streamingTab],
      activeTabId: "tab-1",
      isStreaming: true,
      streamingStartedAt: streamingTab.streamingStartedAt,
      streamingPhase: "chat",
    });

    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    await waitFor(() => expect(areClaudeEventsReady()).toBe(true));
    expect(listeners.has("claude-output")).toBe(true);
    expect(listeners.has("claude-complete")).toBe(true);
    expect(listeners.has("claude-error")).toBe(true);

    // Docked Assistant starts closed — chat message tree is not mounted
    expect(screen.queryByTestId("mock-chat-messages")).not.toBeInTheDocument();

    // Activity Bar pulsing indicator is visible while streaming
    const toggleBtn = screen.getByRole("button", {
      name: "Toggle AI Assistant",
    });
    expect(toggleBtn.querySelector(".animate-ping")).not.toBeNull();

    // Open Assistant -> shows Streaming status badge
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId("mock-chat-messages")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Streaming");

    // Close Assistant mid-stream -> chat tree unmounts, listeners stay attached
    fireEvent.click(screen.getByRole("button", { name: "Close Assistant" }));
    expect(screen.queryByTestId("mock-chat-messages")).not.toBeInTheDocument();
    expect(unlistenSpies.get("claude-output")).not.toHaveBeenCalled();
    expect(unlistenSpies.get("claude-complete")).not.toHaveBeenCalled();
    expect(unlistenSpies.get("claude-error")).not.toHaveBeenCalled();

    // Deliver output chunks and completion while Assistant is closed
    act(() => {
      listeners.get("claude-output")?.({
        payload: {
          tab_id: "tab-1",
          data: JSON.stringify({
            type: "assistant",
            subtype: "streaming_delta",
            message: {
              content: [{ type: "text", text: "Background chunk 1. " }],
            },
          }),
        },
      });
      listeners.get("claude-output")?.({
        payload: {
          tab_id: "tab-1",
          data: JSON.stringify({
            type: "assistant",
            subtype: "streaming_delta",
            message: {
              content: [{ type: "text", text: "Background chunk 2." }],
            },
          }),
        },
      });
    });

    await act(async () => {
      listeners.get("claude-complete")?.({
        payload: { tab_id: "tab-1", success: true },
      });
    });

    await waitFor(() => {
      const tab = useClaudeChatStore
        .getState()
        .tabs.find((t) => t.id === "tab-1");
      expect(tab?.isStreaming).toBe(false);
    });

    // Activity Bar pulsing dot clears on completion
    expect(toggleBtn.querySelector(".animate-ping")).toBeNull();

    // Reopen Assistant -> all chunks are present and Streaming badge is gone
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId("mock-chat-messages").textContent).toContain(
      "Background chunk 1.",
    );
    expect(screen.getByTestId("mock-chat-messages").textContent).toContain(
      "Background chunk 2.",
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("defers sendPrompt backend invoke until in-flight useClaudeEvents listen() calls resolve", async () => {
    const resolvers: Array<() => void> = [];
    vi.mocked(listen).mockImplementation((event, cb) => {
      return new Promise((resolve) => {
        resolvers.push(() => {
          listeners.set(event, cb as (event: { payload: unknown }) => void);
          resolve(() => {});
        });
      });
    });

    const startupWait = waitForClaudeEventsReady({ waitForMount: true });
    let startupResolved = false;
    void startupWait.then(() => {
      startupResolved = true;
    });

    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    expect(areClaudeEventsReady()).toBe(false);

    const sendPromise = useClaudeChatStore
      .getState()
      .sendPrompt("Fix the compile error");

    // Flush microtasks — backend invoke must NOT have fired while listen() is pending
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "run_native_agent",
      expect.anything(),
    );
    expect(startupResolved).toBe(false);

    // Resolve all 3 listen() registrations sequentially
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        const next = resolvers.shift();
        next?.();
        await Promise.resolve();
      });
    }

    await sendPromise;
    await startupWait;

    expect(areClaudeEventsReady()).toBe(true);
    expect(startupResolved).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        tabId: "tab-1",
        prompt: "Fix the compile error",
      }),
    );
  });

  it("forwards focusComposer on openChatDrawer, dismisses docked Assistant on Escape outside inputs, and restores focus", async () => {
    const focusComposerSpy = vi.fn();
    window.addEventListener(CHAT_DRAWER_FOCUS_COMPOSER_EVENT, focusComposerSpy);

    try {
      render(
        <TooltipProvider>
          <div>
            <button type="button" data-testid="external-opener">
              External target
            </button>
            <WorkspaceLayout />
          </div>
        </TooltipProvider>,
      );

      await waitFor(() => expect(areClaudeEventsReady()).toBe(true));

      const opener = screen.getByTestId("external-opener");
      opener.focus();
      expect(document.activeElement).toBe(opener);

      // Open via Cmd+Shift+J / Command Palette event with focusComposer: true
      act(() => {
        openChatDrawer({ focusComposer: true });
      });

      expect(screen.getByTestId("mock-chat-composer")).toBeInTheDocument();
      expect(focusComposerSpy).toHaveBeenCalledTimes(1);

      // Escape inside a textarea MUST NOT close the docked Assistant
      const textarea = screen.getByLabelText("Chat composer input");
      textarea.focus();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("mock-chat-composer")).toBeInTheDocument();

      // Escape outside text inputs closes the docked Assistant and restores focus
      const closeBtn = screen.getByRole("button", { name: "Close Assistant" });
      closeBtn.focus();
      fireEvent.keyDown(window, { key: "Escape" });

      expect(
        screen.queryByTestId("mock-chat-composer"),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(opener);

      // Reopen and close via the docked Close button -> also restores focus
      act(() => {
        openChatDrawer({ focusComposer: true });
      });
      expect(focusComposerSpy).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole("button", { name: "Close Assistant" }));
      expect(
        screen.queryByTestId("mock-chat-composer"),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(opener);
    } finally {
      window.removeEventListener(
        CHAT_DRAWER_FOCUS_COMPOSER_EVENT,
        focusComposerSpy,
      );
    }
  });

  it("renders exactly one resize handle between each adjacent pair of visible panes when code is hidden", async () => {
    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    await waitFor(() => expect(areClaudeEventsReady()).toBe(true));

    // Open Assistant and hide the code pane while Preview stays visible
    act(() => {
      openChatDrawer();
      latestLayoutControls?.setCodeVisible(false);
    });

    const panelGroup = screen.getByTestId("panel-group");
    const children = Array.from(panelGroup.children);

    // Expected order: sidebar -> handle -> assistant -> handle -> preview
    expect(children).toHaveLength(5);
    expect(children[0].getAttribute("data-panel-id")).toBe("sidebar");
    expect(children[1].getAttribute("role")).toBe("separator");
    expect(children[1].getAttribute("aria-label")).toBe("Resize sidebar");
    expect(children[2].getAttribute("data-panel-id")).toBe("assistant");
    expect(children[3].getAttribute("role")).toBe("separator");
    expect(children[3].getAttribute("aria-label")).toBe(
      "Resize assistant and preview",
    );
    expect(children[4].getAttribute("data-panel-id")).toBe("preview");
  });
});
