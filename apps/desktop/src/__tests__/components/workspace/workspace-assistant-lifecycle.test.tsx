import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openChatDrawer } from "@/lib/chat-drawer-events";

const { compileTargetToPdfMock, createSnapshotMock } = vi.hoisted(() => ({
  compileTargetToPdfMock: vi.fn(() => Promise.resolve(new Uint8Array([1]))),
  createSnapshotMock: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/stores/history-store", () => ({
  useHistoryStore: {
    getState: () => ({
      init: vi.fn(() => Promise.resolve()),
      loadSnapshots: vi.fn(() => Promise.resolve()),
      createSnapshot: createSnapshotMock,
      stopReview: vi.fn(),
    }),
  },
}));

vi.mock("@/lib/project-compile", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  compileTargetToPdf: compileTargetToPdfMock,
}));

// Lightweight child stubs for WorkspaceLayout panels outside the AI Assistant
vi.mock("@/components/workspace/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/workspace/sidebar")>()),
  Sidebar: () => <div data-testid="mock-sidebar" />,
}));
vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="mock-tabs" />,
}));
vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => (
    <button type="button" data-testid="mock-editor-focus-target">
      Editor
    </button>
  ),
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
vi.mock("@/components/command-palette", () => ({
  CommandPalette: () => null,
  OPEN_SIDEBAR_SECTION_EVENT: "devprism:open-sidebar-section",
}));
vi.mock("@/components/workspace/panel-resize-handle", () => ({
  WorkspacePanelResizeHandle: ({
    "aria-label": ariaLabel,
  }: {
    "aria-label"?: string;
  }) => <div role="separator" aria-label={ariaLabel} />,
}));

import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  CLAUDE_CODE_PROVIDER_ID,
  useClaudeChatStore,
  type TabState,
} from "@/stores/claude-chat-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

function makeTab(id: string, overrides: Partial<TabState> = {}): TabState {
  return {
    id,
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
    queuedGuidance: [],
    forceQueuedGuidanceOnComplete: false,
    forcedQueuedGuidanceId: null,
    pendingTemporaryFilePaths: [],
    ...overrides,
  };
}

describe("WorkspaceLayout assistant lifecycle and coordination", () => {
  const handlers = new Map<string, (event: { payload: unknown }) => void>();
  const unlistenSpies = new Map<string, ReturnType<typeof vi.fn>>();

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    handlers.clear();
    unlistenSpies.clear();

    Element.prototype.scrollTo = () => {};
    Element.prototype.scrollIntoView = () => {};

    vi.mocked(listen).mockImplementation(async (event, cb) => {
      handlers.set(event, cb as (event: { payload: unknown }) => void);
      const unlisten = vi.fn();
      unlistenSpies.set(event, unlisten);
      return unlisten;
    });

    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "scan_project_folder") {
        return {
          files: [
            {
              path: "/proj/main.tex",
              relative_path: "main.tex",
              name: "main.tex",
              is_dir: false,
            },
          ],
          folders: [],
        };
      }
      if (cmd === "read_tex_file") {
        return "\\documentclass{article}\\begin{document}Updated\\end{document}";
      }
      return null;
    });

    useSettingsStore.getState().setAgentBackend("claude-code");

    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/proj",
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/proj/main.tex",
          content:
            "\\documentclass{article}\\begin{document}Initial\\end{document}",
          type: "tex",
          isDirty: false,
        },
      ],
      folders: [],
      pdfRevision: 0,
      isCompiling: false,
      pendingRecompile: false,
      contentGeneration: 0,
      lastEditedFileId: null,
      compileError: null,
      compileErrorCache: new Map(),
      lastCompiledGenerations: new Map(),
      compiledPageCounts: new Map(),
    });

    const initialTab = makeTab("tab-1");
    useClaudeChatStore.setState({
      tabs: [initialTab],
      activeTabId: initialTab.id,
      activeProjectPath: "/proj",
      messages: [],
      sessionId: null,
      isStreaming: false,
      streamingStartedAt: null,
      streamingPhase: null,
      error: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      pendingInitialPrompt: null,
      pendingAttachments: [],
      pendingComposerInput: null,
      pendingComposerFocus: false,
      pendingPinnedContextRemovalLabels: [],
      selectedModel: "opus",
      selectedProviderCredentialId: CLAUDE_CODE_PROVIDER_ID,
      selectedProviderModels: {},
      effortLevel: "medium",
      _cancelledTabs: new Set(),
    });
  });

  afterEach(() => {
    for (const tab of useClaudeChatStore.getState().tabs) {
      useClaudeChatStore.getState()._clearStreamWatchdog(tab.id);
    }
  });

  it("keeps streaming listeners active across docked assistant close/reopen, updates transcript, refreshes/recompiles, and clears Activity Bar dot", async () => {
    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    // Listeners mount with WorkspaceLayout even while docked assistant is closed.
    await waitFor(() => {
      expect(handlers.has("claude-output")).toBe(true);
      expect(handlers.has("claude-complete")).toBe(true);
      expect(handlers.has("claude-error")).toBe(true);
    });
    expect(
      screen.queryByRole("complementary", { name: "AI Assistant" }),
    ).not.toBeInTheDocument();

    // Open docked assistant and mark tab streaming.
    const toggleBtn = screen.getByRole("button", {
      name: "Toggle AI Assistant",
    });
    fireEvent.click(toggleBtn);
    expect(
      screen.getByRole("complementary", { name: "AI Assistant" }),
    ).toBeInTheDocument();

    act(() => {
      const streamingTab = makeTab("tab-1", {
        isStreaming: true,
        streamingStartedAt: Date.now(),
        streamingPhase: "chat",
      });
      useClaudeChatStore.setState({
        tabs: [streamingTab],
        activeTabId: "tab-1",
        isStreaming: true,
        streamingPhase: "chat",
      });
    });

    // Activity Bar pulsing streaming dot is visible.
    expect(toggleBtn.querySelector(".animate-ping")).not.toBeNull();

    // Close docked assistant mid-stream.
    fireEvent.click(screen.getByRole("button", { name: "Close Assistant" }));
    expect(
      screen.queryByRole("complementary", { name: "AI Assistant" }),
    ).not.toBeInTheDocument();

    // Listeners must NOT be unregistered when the drawer unmounts.
    expect(unlistenSpies.get("claude-output")).not.toHaveBeenCalled();
    expect(unlistenSpies.get("claude-complete")).not.toHaveBeenCalled();
    expect(unlistenSpies.get("claude-error")).not.toHaveBeenCalled();
    expect(toggleBtn.querySelector(".animate-ping")).not.toBeNull();

    // Deliver streaming output and completion while drawer is closed.
    act(() => {
      handlers.get("claude-output")!({
        payload: {
          tab_id: "tab-1",
          data: JSON.stringify({
            type: "assistant",
            message: {
              content: [{ type: "text", text: "Finished in background" }],
            },
          }),
        },
      });
      // Simulate file content edit so post-agent recompile runs.
      useDocumentStore.setState((s) => ({
        contentGeneration: s.contentGeneration + 1,
      }));
      handlers.get("claude-complete")!({
        payload: { tab_id: "tab-1", success: true },
      });
    });

    await waitFor(() => {
      expect(useClaudeChatStore.getState().isStreaming).toBe(false);
    });
    await waitFor(() => {
      expect(compileTargetToPdfMock).toHaveBeenCalled();
    });

    // Activity Bar pulsing dot clears once background stream completes.
    expect(toggleBtn.querySelector(".animate-ping")).toBeNull();

    // Transcript contains the message received while closed.
    const msgs = useClaudeChatStore.getState().messages;
    expect(
      msgs.some((m) =>
        m.message?.content?.some(
          (c) =>
            c.type === "text" && c.text?.includes("Finished in background"),
        ),
      ),
    ).toBe(true);

    // Reopening the docked assistant displays the transcript without duplicating listeners.
    fireEvent.click(toggleBtn);
    expect(
      screen.getByRole("complementary", { name: "AI Assistant" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Finished in background")).toBeInTheDocument();
    expect(vi.mocked(listen)).toHaveBeenCalledTimes(3);
  });

  it("awaits Tauri listener readiness in sendPrompt before invoking the backend", async () => {
    let resolveErrorListen!: (unlisten: () => void) => void;
    const errorListenPromise = new Promise<() => void>((resolve) => {
      resolveErrorListen = resolve;
    });

    vi.mocked(listen).mockImplementation(async (event, cb) => {
      handlers.set(event, cb as (event: { payload: unknown }) => void);
      if (event === "claude-error") {
        return errorListenPromise;
      }
      return () => {};
    });

    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    // Wait until claude-output and claude-complete are registered while claude-error is still pending.
    await waitFor(() => {
      expect(handlers.has("claude-error")).toBe(true);
    });

    const sendPromise = useClaudeChatStore
      .getState()
      .sendPrompt("Fix compilation error");

    // Flush microtasks/timers; backend invoke must still be blocked on listener readiness.
    await new Promise((r) => setTimeout(r, 20));
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith(
      "run_native_agent",
      expect.anything(),
    );

    // Resolve the final listener registration.
    resolveErrorListen(() => {});
    await sendPromise;

    expect(vi.mocked(invoke)).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        projectPath: "/proj",
        tabId: "tab-1",
      }),
    );
  });

  it("hands off focus to ChatComposer on mount and when already open, and restores focus to opener on close", async () => {
    render(
      <TooltipProvider>
        <WorkspaceLayout />
      </TooltipProvider>,
    );

    const editorTarget = screen.getByTestId("mock-editor-focus-target");
    editorTarget.focus();
    expect(document.activeElement).toBe(editorTarget);

    // Open and focus while closed (e.g. Cmd+Shift+J or Command Palette).
    act(() => {
      openChatDrawer({ focusComposer: true });
    });

    await waitFor(() => {
      const textarea = document.querySelector("textarea");
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);
    });

    // Move focus back to editor while assistant stays open, then request focus again.
    editorTarget.focus();
    expect(document.activeElement).toBe(editorTarget);

    act(() => {
      openChatDrawer({ focusComposer: true });
    });

    await waitFor(() => {
      const textarea = document.querySelector("textarea");
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);
    });

    // Closing the docked assistant restores focus to the opener element.
    fireEvent.click(screen.getByRole("button", { name: "Close Assistant" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("complementary", { name: "AI Assistant" }),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(editorTarget);
    });
  });
});
