import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

const { mockDocumentState, getDocumentState, createSnapshotMock } = vi.hoisted(
  () => ({
    mockDocumentState: {} as any,
    getDocumentState: vi.fn(),
    createSnapshotMock: vi.fn(() => Promise.resolve(null)),
  }),
);

vi.mock("@/stores/document-store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/stores/document-store")>();
  return {
    ...actual,
    useDocumentStore: {
      getState: getDocumentState,
    },
  };
});

vi.mock("@/stores/history-store", () => ({
  useHistoryStore: {
    getState: vi.fn(() => ({
      createSnapshot: createSnapshotMock,
    })),
  },
}));

import {
  CLAUDE_CODE_PROVIDER_ID,
  resetManviResumeForTests,
  stopStreamingTab,
  STREAM_STALLED_ERROR,
  useClaudeChatStore,
} from "@/stores/claude-chat-store";
import { useSettingsStore } from "@/stores/settings-store";

function resetClaudeChatStore() {
  useClaudeChatStore.setState({
    messages: [],
    sessionId: null,
    isStreaming: false,
    streamingStartedAt: null,
    streamingPhase: null,
    error: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    tabOrder: ["tab-default"],
    tabMetaById: {
      "tab-default": {
        id: "tab-default",
        title: "New Chat",
        projectPath: "/project",
        sessionId: null,
        providerKey: CLAUDE_CODE_PROVIDER_ID,
        sessionProviderKey: null,
        isStreaming: false,
        streamingStartedAt: null,
        streamingPhase: null,
        error: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        draft: { input: "", pinnedContexts: [] },
      },
    },
    committedMessagesByTabId: { "tab-default": [] },
    activeStreamByTabId: { "tab-default": null },
    activeTabId: "tab-default",
    activeProjectPath: "/project",
    pendingInitialPrompt: null,
    pendingAttachments: [],
    pendingPinnedContextRemovalLabels: [],
    selectedModel: "opus",
    selectedProviderCredentialId: CLAUDE_CODE_PROVIDER_ID,
    selectedProviderModels: {},
    effortLevel: "medium",
    _cancelledTabs: new Set(),
  });
}

function invokeArgs(command: string): any {
  const calls = vi
    .mocked(invoke)
    .mock.calls.filter((call) => call[0] === command);
  return calls[calls.length - 1]?.[1];
}

function setMockDocumentState(overrides: Partial<any> = {}) {
  const content = ["Line 1", "Line 2", "Line 3", "Line 4"].join("\n");

  const state = {
    projectRoot: "/project",
    files: [
      {
        id: "main.tex",
        name: "main.tex",
        relativePath: "main.tex",
        absolutePath: "/project/main.tex",
        type: "tex",
        content,
        isDirty: false,
      },
    ],
    activeFileId: "main.tex",
    selectionRange: null,
    compileError: null,
    compileErrorCache: new Map(),
    lastCompiledGenerations: new Map(),
    compiledPageCounts: new Map(),
    contentGeneration: 0,
    isCompiling: false,
    saveAllFiles: vi.fn(() => Promise.resolve()),
    refreshFiles: vi.fn(() => Promise.resolve()),
    reloadFile: vi.fn(() => Promise.resolve()),
    ...overrides,
  };

  Object.keys(mockDocumentState).forEach(
    (key) => delete mockDocumentState[key],
  );
  Object.assign(mockDocumentState, state);
  getDocumentState.mockImplementation(() => mockDocumentState);
  return state;
}

describe("useClaudeChatStore.sendPrompt context assembly", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve(null));
    resetClaudeChatStore();
    setMockDocumentState();
    useSettingsStore.getState().setAgentBackend("claude-code");
  });

  it("uses a plain file label and full file content for whole-file mentions", async () => {
    const wholeFileText =
      "\\section{Intro}\nThis is the full file.\n\\textbf{Important note}";

    await useClaudeChatStore.getState().sendPrompt("Please revise this", {
      label: "@main.tex",
      filePath: "main.tex",
      selectedText: wholeFileText,
    });

    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        projectPath: "/project",
        tabId: "tab-default",
        chatProvider: "anthropic",
        activeFile: "main.tex",
        selection: wholeFileText,
        prompt: "Please revise this",
      }),
    );

    const prompt = invokeArgs("run_native_agent")?.prompt as string;
    expect(prompt).not.toContain("[Currently open file:");
    expect(prompt).not.toContain("[Selection: @main.tex]");
    expect(prompt).not.toContain(wholeFileText);

    const userText =
      useClaudeChatStore.getState().messages[0].message?.content?.[0].text;
    expect(userText).toBe("@main.tex\nPlease revise this");
  });

  it("uses a line-range label and only the selected slice for selection context", async () => {
    const state = setMockDocumentState({
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/project/main.tex",
          type: "tex",
          content: "alpha\nbeta\ngamma\ndelta",
          isDirty: false,
        },
      ],
      selectionRange: { start: 6, end: 16 },
    });

    await useClaudeChatStore.getState().sendPrompt("Please revise this");

    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        projectPath: "/project",
        tabId: "tab-default",
        chatProvider: "anthropic",
        activeFile: "main.tex",
        selection: "beta\ngamma",
        selectionStartLine: 2,
        selectionEndLine: 3,
        prompt: "Please revise this",
      }),
    );

    const prompt = invokeArgs("run_native_agent")?.prompt as string;
    expect(prompt).not.toContain("[Currently open file:");
    expect(prompt).not.toContain("alpha");
    expect(prompt).not.toContain("delta");

    const userText =
      useClaudeChatStore.getState().messages[0].message?.content?.[0].text;
    // Display chip uses a readable line range (the prompt's `[Selection: …]`
    // block above still carries the precise line:col form for the model).
    expect(userText).toBe("@main.tex:2-3\nPlease revise this");
    expect(state.saveAllFiles).not.toHaveBeenCalled();
    expect(createSnapshotMock).toHaveBeenCalledWith(
      "/project",
      "[claude] Before Claude",
    );
  });

  it("shows the open file chip on Claude chat when nothing is selected", async () => {
    await useClaudeChatStore.getState().sendPrompt("hello");

    const userText =
      useClaudeChatStore.getState().messages[0].message?.content?.[0].text;
    expect(userText).toBe("@main.tex\nhello");
    expect(invokeArgs("run_native_agent")).toEqual(
      expect.objectContaining({
        chatProvider: "anthropic",
        activeFile: "main.tex",
        prompt: "hello",
        selection: null,
      }),
    );
  });

  it("keeps provider-switch context fresh when messages arrive during prep", async () => {
    useClaudeChatStore.setState((state) => ({
      sessionId: "qwen-session",
      selectedProviderCredentialId: CLAUDE_CODE_PROVIDER_ID,
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          sessionId: "qwen-session",
          providerKey: CLAUDE_CODE_PROVIDER_ID,
          sessionProviderKey: "openai-compatible:qwen-cred",
        },
      },
      committedMessagesByTabId: {
        ...state.committedMessagesByTabId,
        "tab-default": [
          {
            type: "user",
            message: {
              content: [{ type: "text", text: "Old DS question" }],
            },
          },
          {
            type: "assistant",
            message: {
              content: [{ type: "text", text: "Old DS answer" }],
            },
          },
        ],
      },
    }));
    setMockDocumentState({
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/project/main.tex",
          type: "tex",
          content: "Line 1",
          isDirty: true,
        },
      ],
      saveAllFiles: vi.fn(async () => {
        // A finishing stream appends a message while sendPrompt is awaiting prep.
        useClaudeChatStore.setState((s) => ({
          committedMessagesByTabId: {
            ...s.committedMessagesByTabId,
            "tab-default": [
              ...(s.committedMessagesByTabId["tab-default"] ?? []),
              {
                type: "assistant",
                message: {
                  content: [{ type: "text", text: "Late DS answer" }],
                },
              },
            ],
          },
        }));
      }),
    });

    await useClaudeChatStore.getState().sendPrompt("Use Claude now");

    const prompt = invokeArgs("run_native_agent").prompt;
    expect(prompt).toContain("Late DS answer");
    expect(prompt).toContain("Use Claude now");
  });

  it("sends Claude through Manvi when the Claude provider option is selected", async () => {
    useClaudeChatStore.setState({
      selectedProviderCredentialId: CLAUDE_CODE_PROVIDER_ID,
    });

    await useClaudeChatStore.getState().sendPrompt("Use Claude");

    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        chatProvider: "anthropic",
        providerCredentialId: null,
        model: "claude-opus-5-5",
      }),
    );
  });

  it("starts Claude Code with prior context when switching from a direct provider", async () => {
    useClaudeChatStore.setState((state) => ({
      sessionId: "qwen-session",
      selectedProviderCredentialId: CLAUDE_CODE_PROVIDER_ID,
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          sessionId: "qwen-session",
          providerKey: CLAUDE_CODE_PROVIDER_ID,
          sessionProviderKey: "openai-compatible:qwen-cred",
        },
      },
      committedMessagesByTabId: {
        ...state.committedMessagesByTabId,
        "tab-default": [
          {
            type: "user",
            message: {
              content: [{ type: "text", text: "Old DS question" }],
            },
          },
          {
            type: "assistant",
            message: {
              content: [{ type: "text", text: "Old DS answer" }],
            },
          },
        ],
      },
    }));

    await useClaudeChatStore.getState().sendPrompt("Use Claude now");

    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        chatProvider: "anthropic",
        providerCredentialId: null,
        sessionId: null,
        prompt: expect.stringContaining("[Provider switch context]"),
      }),
    );
    const prompt = invokeArgs("run_native_agent").prompt;
    expect(prompt).toContain("Old DS question");
    expect(prompt).toContain("Old DS answer");
    expect(prompt).toContain("Use Claude now");
    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(([command]) => command === "resume_claude_code"),
    ).toBe(false);
  });

  it("keeps the same backend session when switching between OpenAI-compatible providers", async () => {
    useClaudeChatStore.setState((state) => ({
      sessionId: "shared-session",
      selectedProviderCredentialId: "deepseek-cred",
      selectedProviderModels: { "deepseek-cred": "deepseek-chat" },
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          sessionId: "shared-session",
          providerKey: "openai-compatible:deepseek-cred",
          sessionProviderKey: "openai-compatible:qwen-cred",
        },
      },
    }));

    await useClaudeChatStore.getState().sendPrompt("Use DeepSeek now");

    expect(invoke).toHaveBeenCalledWith(
      "resume_claude_code",
      expect.objectContaining({
        sessionId: "shared-session",
        providerCredentialId: "deepseek-cred",
        providerModelOverride: "deepseek-chat",
      }),
    );
  });

  it("passes an OpenAI-compatible model override with the provider credential", async () => {
    useClaudeChatStore.getState().setSelectedProviderCredentialId("qwen-cred");
    useClaudeChatStore.setState({
      selectedProviderModels: { "qwen-cred": "qwen3.7-plus" },
    });

    await useClaudeChatStore.getState().sendPrompt("Use Qwen");

    expect(invoke).toHaveBeenCalledWith(
      "execute_claude_code",
      expect.objectContaining({
        providerCredentialId: "qwen-cred",
        providerModelOverride: "qwen3.7-plus",
      }),
    );
  });
});

describe("useClaudeChatStore.resumeSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve(null));
    resetClaudeChatStore();
    setMockDocumentState();
    useSettingsStore.getState().setAgentBackend("claude-code");
  });

  it("restores token totals from loaded session history", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([
      {
        type: "user",
        message: { content: [{ type: "text", text: "hello" }] },
      },
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 11, output_tokens: 7 },
        },
      },
      {
        type: "result",
        subtype: "success",
        usage: { input_tokens: 13, output_tokens: 5 },
      },
    ]);

    await useClaudeChatStore.getState().resumeSession("session-123");

    expect(invoke).toHaveBeenCalledWith("load_session_history", {
      projectPath: "/project",
      sessionId: "session-123",
    });

    const state = useClaudeChatStore.getState();
    expect(state.sessionId).toBe("session-123");
    expect(state.messages).toHaveLength(3);
    expect(state.totalInputTokens).toBe(24);
    expect(state.totalOutputTokens).toBe(12);
  });

  it("does not reuse a tab from another project with the same session id", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([
      {
        type: "user",
        message: { content: [{ type: "text", text: "from current project" }] },
      },
    ]);

    useClaudeChatStore.setState((state) => {
      const baseTab = state.tabMetaById["tab-default"];
      return {
        tabOrder: ["tab-current", "tab-other"],
        tabMetaById: {
          "tab-current": {
            ...baseTab,
            id: "tab-current",
            projectPath: "/project",
            sessionId: null,
          },
          "tab-other": {
            ...baseTab,
            id: "tab-other",
            title: "Other project",
            projectPath: "/other-project",
            sessionId: "shared-session-id",
          },
        },
        committedMessagesByTabId: {
          "tab-current": [],
          "tab-other": [
            {
              type: "user",
              message: {
                content: [{ type: "text", text: "from another project" }],
              },
            },
          ],
        },
        activeStreamByTabId: {
          "tab-current": null,
          "tab-other": null,
        },
        activeTabId: "tab-current",
        activeProjectPath: "/project",
        messages: [],
        sessionId: null,
      };
    });

    await useClaudeChatStore.getState().resumeSession("shared-session-id");

    expect(invoke).toHaveBeenCalledWith("load_session_history", {
      projectPath: "/project",
      sessionId: "shared-session-id",
    });

    const state = useClaudeChatStore.getState();
    const otherProjectMessages = state.committedMessagesByTabId["tab-other"];
    expect(state.activeTabId).toBe("tab-current");
    expect(state.activeProjectPath).toBe("/project");
    expect(state.messages[0].message?.content?.[0].text).toBe(
      "from current project",
    );
    expect(otherProjectMessages?.[0].message?.content?.[0].text).toBe(
      "from another project",
    );
  });

  it("hides internal file and pasted-image context when restoring history", async () => {
    const tempImagePath = [
      "C:\\Temp",
      "DevPrism",
      "chat-pastes",
      "1781110224092-1-paste-1781110223586-1.png",
    ].join("\\");
    const restoredPrompt = [
      "[Currently open file: main.tex]",
      "[Selection: Pasted image]",
      "[Selected text:",
      `[Temporary pasted image: ${tempImagePath}]`,
      "Use this image file as visual context for the user's message.",
      "]",
      "",
      "Please inspect this image",
    ].join("\n");

    vi.mocked(invoke).mockResolvedValueOnce([
      {
        type: "user",
        message: {
          content: restoredPrompt,
        },
      },
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "OK" }],
        },
      },
    ]);

    await useClaudeChatStore.getState().resumeSession("session-with-image");

    const state = useClaudeChatStore.getState();
    const userContent = state.messages[0].message?.content as any;
    const activeTab = state.tabMetaById[state.activeTabId];

    expect(userContent).toBe("Pasted image\nPlease inspect this image");
    expect(userContent).not.toContain("[Currently open file:");
    expect(userContent).not.toContain("[Temporary pasted image:");
    expect(activeTab?.title).toBe("Please inspect this image");
  });
});

describe("useClaudeChatStore resumeSession history loading", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve(null));
    resetClaudeChatStore();
    setMockDocumentState();
    useSettingsStore.getState().setAgentBackend("claude-code");
  });

  it("flags historyLoading during load and rejects sendPrompt until it completes", async () => {
    let resolveHistory!: (value: any[]) => void;
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "load_session_history") {
        return new Promise<any[]>((resolve) => {
          resolveHistory = () =>
            resolve([
              {
                type: "user",
                message: { content: [{ type: "text", text: "loaded msg" }] },
              },
            ]);
        });
      }
      return Promise.resolve(null);
    });

    const resumePromise = useClaudeChatStore
      .getState()
      .resumeSession("session-load-guard");

    const activeTab = () => {
      const s = useClaudeChatStore.getState();
      return s.tabMetaById[s.activeTabId]!;
    };
    const activeMessages = () => {
      const s = useClaudeChatStore.getState();
      return s.committedMessagesByTabId[s.activeTabId] ?? [];
    };

    expect(activeTab().historyLoading).toBe(true);

    await useClaudeChatStore.getState().sendPrompt("too early");

    // The prompt must have been a no-op: no message appended, no CLI invoked.
    expect(activeMessages()).toHaveLength(0);
    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(
          ([command]) =>
            command === "execute_claude_code" || command === "run_native_agent",
        ),
    ).toBe(false);

    resolveHistory([]);
    await resumePromise;

    expect(activeTab().historyLoading).toBe(false);
    expect(activeMessages()[0]?.message?.content?.[0]?.text).toBe(
      "loaded msg",
    );

    vi.mocked(invoke).mockClear();
    await useClaudeChatStore.getState().sendPrompt("now fine");
    // A loaded Claude CLI session id is not a Manvi resume.
    const sentCommands = vi
      .mocked(invoke)
      .mock.calls.map(([command]) => command);
    expect(sentCommands).toContain("run_native_agent");
    expect(sentCommands).not.toContain("resume_claude_code");
    expect(invokeArgs("run_native_agent")?.sessionId).toBeNull();
  });

  it("clears historyLoading even when loading fails", async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "load_session_history") {
        return Promise.reject(new Error("session file vanished"));
      }
      return Promise.resolve(null);
    });

    await useClaudeChatStore.getState().resumeSession("session-fail-load");

    const s = useClaudeChatStore.getState();
    const tab = s.tabMetaById[s.activeTabId]!;
    expect(tab.historyLoading).toBe(false);

    vi.mocked(invoke).mockClear();
    await useClaudeChatStore.getState().sendPrompt("after failure");
    // The assigned id is a Claude CLI id, so the turn is a new Manvi run.
    const sentCommands = vi
      .mocked(invoke)
      .mock.calls.map(([command]) => command);
    expect(sentCommands).toContain("run_native_agent");
    expect(sentCommands).not.toContain("resume_claude_code");
    expect(invokeArgs("run_native_agent")?.sessionId).toBeNull();
  });
});

describe("useClaudeChatStore native agent", () => {
  beforeEach(() => {
    resetClaudeChatStore();
    setMockDocumentState();
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve(null));
    createSnapshotMock.mockClear();
    useSettingsStore.getState().setAgentBackend("native-ollama");
  });

  afterEach(() => {
    useSettingsStore.getState().setAgentBackend("claude-code");
  });

  function lastNativeArgs(): any {
    const calls = vi
      .mocked(invoke)
      .mock.calls.filter((c) => c[0] === "run_native_agent");
    return calls[calls.length - 1]?.[1] as any;
  }

  // Use a unique tab id per test so the module-level "seeded" set doesn't leak.
  function useTabWithMessages(id: string, messages: any[]) {
    useClaudeChatStore.setState((s) => {
      const base = s.tabMetaById[s.activeTabId] ?? s.tabMetaById[s.tabOrder[0]];
      return {
        tabOrder: [id],
        tabMetaById: { [id]: { ...base, id } },
        committedMessagesByTabId: { [id]: messages },
        activeStreamByTabId: { [id]: null },
        activeTabId: id,
      };
    });
  }

  it("seeds the first native turn with prior conversation context", async () => {
    useTabWithMessages("tab-native-seed", [
      {
        type: "user",
        message: { content: [{ type: "text", text: "earlier question" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "earlier answer" }] },
      },
    ]);

    await useClaudeChatStore.getState().sendPrompt("follow up question");
    const first = lastNativeArgs();
    expect(first).toBeTruthy();
    expect(first.prompt).toContain("[Provider switch context]");
    expect(first.prompt).toContain("earlier question");
    expect(first.prompt).toContain("earlier answer");
    expect(first.prompt).toContain("follow up question");

    // A later turn (simulate the previous one finishing) must NOT re-seed.
    useClaudeChatStore.setState((s) => ({
      tabMetaById: {
        ...s.tabMetaById,
        "tab-native-seed": {
          ...s.tabMetaById["tab-native-seed"],
          isStreaming: false,
        },
      },
    }));
    vi.mocked(invoke).mockClear();
    await useClaudeChatStore.getState().sendPrompt("another question");
    const second = lastNativeArgs();
    expect(second.prompt).not.toContain("[Provider switch context]");
    expect(second.prompt).toContain("another question");
  });

  it("does not seed when the tab has no prior messages", async () => {
    useTabWithMessages("tab-native-empty", []);
    await useClaudeChatStore.getState().sendPrompt("first question");
    const args = lastNativeArgs();
    expect(args).toBeTruthy();
    expect(args.prompt).not.toContain("[Provider switch context]");
    expect(args.prompt).toContain("first question");
  });

  it("forwards the configured native Ollama model", async () => {
    useSettingsStore.getState().setNativeOllamaModel("llama3.2:latest");
    useTabWithMessages("tab-native-model", []);
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(lastNativeArgs().model).toBe("llama3.2:latest");
    useSettingsStore.getState().setNativeOllamaModel(null);
  });

  it("creates an agent-labelled snapshot before native edits", async () => {
    useTabWithMessages("tab-native-snapshot", []);
    await useClaudeChatStore.getState().sendPrompt("edit the intro");
    expect(createSnapshotMock).toHaveBeenCalledWith(
      "/project",
      "[agent] Before AI edit",
    );
  });

  it("forwards the open editor file so deictic prompts resolve", async () => {
    // setMockDocumentState() (beforeEach) opens main.tex as the active file.
    useTabWithMessages("tab-native-activefile", []);
    await useClaudeChatStore.getState().sendPrompt("fix this paragraph");
    expect(lastNativeArgs().activeFile).toBe("main.tex");
  });

  it("forwards null when no editor file is open", async () => {
    setMockDocumentState({ activeFileId: "" });
    useTabWithMessages("tab-native-noactive", []);
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(lastNativeArgs().activeFile).toBeNull();
  });

  it("forwards the selected text so 'this paragraph' is precise", async () => {
    // The mock file content is "Line 1\nLine 2\n…"; select the first line.
    setMockDocumentState({ selectionRange: { start: 0, end: 6 } });
    useTabWithMessages("tab-native-selection", []);
    await useClaudeChatStore.getState().sendPrompt("fix this");
    expect(lastNativeArgs().selection).toBe("Line 1");
  });

  it("forwards null selection when nothing is selected", async () => {
    setMockDocumentState({ selectionRange: null });
    useTabWithMessages("tab-native-nosel", []);
    await useClaudeChatStore.getState().sendPrompt("hi");
    expect(lastNativeArgs().selection).toBeNull();
  });

  it("sends the raw prompt (no '[Currently open file]' ctx) — single path", async () => {
    // File + selection ride the structured channel, not the user prompt, so the
    // same context isn't embedded twice (and can't go stale in history).
    setMockDocumentState({ selectionRange: { start: 0, end: 6 } });
    useTabWithMessages("tab-native-noctx", []);
    await useClaudeChatStore.getState().sendPrompt("fix this");
    const args = lastNativeArgs();
    expect(args.prompt).toBe("fix this");
    expect(args.prompt).not.toContain("[Currently open file");
    expect(args.selection).toBe("Line 1");
    expect(args.activeFile).toBe("main.tex");
  });

  it("prefers the toolbar's explicit context over the live selection", async () => {
    // The toolbar clears the live selection on dismiss, so its explicit
    // selectedText must win even though selectionRange still points elsewhere.
    setMockDocumentState({ selectionRange: { start: 0, end: 6 } });
    useTabWithMessages("tab-native-ctxoverride", []);
    await useClaudeChatStore.getState().sendPrompt("Proofread this", {
      label: "main.tex:1:1-1:20",
      selectedText: "explicit toolbar selection",
    } as any);
    expect(lastNativeArgs().selection).toBe("explicit toolbar selection");
  });

  it("forwards the selection's line range from live offsets", async () => {
    // Content "Line 1\nLine 2\nLine 3\nLine 4"; offsets 7..13 cover "Line 2".
    setMockDocumentState({ selectionRange: { start: 7, end: 13 } });
    useTabWithMessages("tab-native-lines", []);
    await useClaudeChatStore.getState().sendPrompt("rewrite this");
    const args = lastNativeArgs();
    expect(args.selectionStartLine).toBe(2);
    expect(args.selectionEndLine).toBe(2);
  });

  it("derives the line range from a toolbar selection by locating it", async () => {
    // No live selection; the unique selectedText is found in the content.
    setMockDocumentState({ selectionRange: null });
    useTabWithMessages("tab-native-locate", []);
    await useClaudeChatStore.getState().sendPrompt("fix", {
      label: "main.tex",
      selectedText: "Line 3",
    } as any);
    const args = lastNativeArgs();
    expect(args.selection).toBe("Line 3");
    expect(args.selectionStartLine).toBe(3);
    expect(args.selectionEndLine).toBe(3);
  });

  it("leaves the line range null when nothing is selected", async () => {
    setMockDocumentState({ selectionRange: null });
    useTabWithMessages("tab-native-noline", []);
    await useClaudeChatStore.getState().sendPrompt("hi");
    const args = lastNativeArgs();
    expect(args.selectionStartLine).toBeNull();
    expect(args.selectionEndLine).toBeNull();
  });

  function lastUserText(tabId: string): string {
    const msgs = useClaudeChatStore.getState().committedMessagesByTabId[tabId] ?? [];
    const last = [...msgs]
      .reverse()
      .find((m) => m.type === "user");
    const c = last?.message?.content as any;
    return Array.isArray(c) ? (c[0]?.text ?? "") : (c ?? "");
  }

  it("shows the active-file chip even without a selection (native)", async () => {
    setMockDocumentState({ selectionRange: null });
    useTabWithMessages("tab-native-chip", []);
    await useClaudeChatStore.getState().sendPrompt("fix this");
    // A leading "@file" line is rendered as a context chip by the UI.
    expect(lastUserText("tab-native-chip")).toBe("@main.tex\nfix this");
  });

  it("shows the selected line range in the chip", async () => {
    // Content "Line 1\nLine 2\n…"; offsets 7..13 cover line 2 only.
    setMockDocumentState({ selectionRange: { start: 7, end: 13 } });
    useTabWithMessages("tab-native-chiplines", []);
    await useClaudeChatStore.getState().sendPrompt("rewrite this");
    expect(lastUserText("tab-native-chiplines")).toBe(
      "@main.tex:2\nrewrite this",
    );
  });

  it("shows a multi-line range in the chip", async () => {
    // Offsets 0..13 span lines 1-2.
    setMockDocumentState({ selectionRange: { start: 0, end: 13 } });
    useTabWithMessages("tab-native-chiprange", []);
    await useClaudeChatStore.getState().sendPrompt("tighten this");
    expect(lastUserText("tab-native-chiprange")).toBe(
      "@main.tex:1-2\ntighten this",
    );
  });

  it("seeds native turn with messages appended during prep (fresh read)", async () => {
    useTabWithMessages("tab-native-freshseed", [
      {
        type: "user",
        message: { content: [{ type: "text", text: "earlier question" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "earlier answer" }] },
      },
    ]);
    setMockDocumentState({
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/project/main.tex",
          type: "tex",
          content: "Line 1",
          isDirty: true,
        },
      ],
      saveAllFiles: vi.fn(async () => {
        useClaudeChatStore.setState((s) => ({
          committedMessagesByTabId: {
            ...s.committedMessagesByTabId,
            "tab-native-freshseed": [
              ...(s.committedMessagesByTabId["tab-native-freshseed"] ?? []),
              {
                type: "assistant",
                message: {
                  content: [{ type: "text", text: "late answer" }],
                },
              },
            ],
          },
        }));
      }),
    });

    await useClaudeChatStore.getState().sendPrompt("follow up question");

    const args = lastNativeArgs();
    expect(args.prompt).toContain("earlier question");
    expect(args.prompt).toContain("late answer");
  });

  it("still seeds provider switch context when the first native invoke fails", async () => {
    useTabWithMessages("tab-native-retry-seed", [
      {
        type: "user",
        message: { content: [{ type: "text", text: "earlier question" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "earlier answer" }] },
      },
    ]);

    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "run_native_agent") {
        return Promise.reject(new Error("[E_AUTH] Groq API key is missing"));
      }
      return Promise.resolve(null);
    });

    await useClaudeChatStore.getState().sendPrompt("follow up question");
    const first = lastNativeArgs();
    expect(first.prompt).toContain("[Provider switch context]");
    expect(first.prompt).toContain("earlier question");

    useClaudeChatStore.setState((s) => ({
      tabMetaById: {
        ...s.tabMetaById,
        "tab-native-retry-seed": {
          ...s.tabMetaById["tab-native-retry-seed"],
          isStreaming: false,
          error: null,
        },
      },
    }));

    vi.mocked(invoke).mockClear();
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "run_native_agent") return Promise.resolve(null);
      return Promise.resolve(null);
    });

    await useClaudeChatStore.getState().sendPrompt("retry question");
    const second = lastNativeArgs();
    expect(second.prompt).toContain("[Provider switch context]");
    expect(second.prompt).toContain("earlier question");
    expect(second.prompt).toContain("retry question");
  });
});

describe("useClaudeChatStore.sendPrompt native prep watchdog", () => {
  const STREAM_BOOTSTRAP_MS = 300_000;
  const STREAM_IDLE_MS = 180_000;
  const PREP_HEARTBEAT_MS = 30_000;

  beforeEach(() => {
    vi.useFakeTimers();
    resetClaudeChatStore();
    setMockDocumentState();
    vi.mocked(invoke).mockReset();
    createSnapshotMock.mockClear();
    useSettingsStore.getState().setAgentBackend("native-ollama");
  });

  afterEach(async () => {
    useClaudeChatStore.getState()._clearStreamWatchdog("tab-native-wd");
    vi.useRealTimers();
    useSettingsStore.getState().setAgentBackend("claude-code");
  });

  it("keeps the bootstrap watchdog armed while prep ticks during a pending invoke", async () => {
    useClaudeChatStore.setState((s) => {
      const base = s.tabMetaById["tab-default"];
      return {
        tabOrder: ["tab-native-wd"],
        tabMetaById: { "tab-native-wd": { ...base, id: "tab-native-wd" } },
        committedMessagesByTabId: { "tab-native-wd": [] },
        activeStreamByTabId: { "tab-native-wd": null },
        activeTabId: "tab-native-wd",
      };
    });

    let resolveNative!: () => void;
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "run_native_agent") {
        return new Promise((resolve) => {
          resolveNative = () => resolve(null);
        });
      }
      return Promise.resolve(null);
    });

    const sendPromise = useClaudeChatStore.getState().sendPrompt("hello");

    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
      if (
        vi.mocked(invoke).mock.calls.some((c) => c[0] === "run_native_agent")
      ) {
        break;
      }
    }

    expect(
      vi.mocked(invoke).mock.calls.some((c) => c[0] === "run_native_agent"),
    ).toBe(true);

    const tab = () =>
      useClaudeChatStore.getState().tabMetaById["tab-native-wd"];

    expect(tab()?.isStreaming).toBe(true);
    expect(tab()?.streamingPhase).toBe("prep");

    // Past the idle window — would stall here if prep ticks demoted bootstrap.
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS + 1);
    expect(tab()?.isStreaming).toBe(true);
    expect(tab()?.error).toBeNull();

    // A few prep heartbeats while still under the bootstrap cap.
    await vi.advanceTimersByTimeAsync(PREP_HEARTBEAT_MS * 2);
    expect(tab()?.isStreaming).toBe(true);
    expect(tab()?.error).toBeNull();

    // Remaining bootstrap budget — watchdog should trip now.
    await vi.advanceTimersByTimeAsync(
      STREAM_BOOTSTRAP_MS - STREAM_IDLE_MS - PREP_HEARTBEAT_MS * 2,
    );
    expect(tab()?.isStreaming).toBe(false);
    expect(tab()?.error).toBe(STREAM_STALLED_ERROR);

    vi.useRealTimers();
    resolveNative();
    await sendPromise.catch(() => {});
  });
});

describe("useClaudeChatStore.sendPrompt backend routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve(null));
    resetClaudeChatStore();
    resetManviResumeForTests();
    localStorage.clear();
    setMockDocumentState();
  });

  it("routes native-ollama to run_native_agent", async () => {
    useSettingsStore.getState().setAgentBackend("native-ollama");
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({ chatProvider: "ollama" }),
    );
  });

  it("routes native-groq to run_native_agent with openai-compat", async () => {
    useSettingsStore.getState().setAgentBackend("native-groq");
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({ chatProvider: "openai-compat" }),
    );
  });

  it("routes cursor-cli to execute_cursor_agent", async () => {
    useSettingsStore.getState().setAgentBackend("cursor-cli");
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invoke).toHaveBeenCalledWith(
      "execute_cursor_agent",
      expect.objectContaining({ tabId: "tab-default" }),
    );
  });

  it("routes claude-code to run_native_agent with the Anthropic catalogue id", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invoke).toHaveBeenCalledWith(
      "run_native_agent",
      expect.objectContaining({
        chatProvider: "anthropic",
        model: "claude-opus-5-5",
        tabId: "tab-default",
        activeFile: "main.tex",
        prompt: "hello",
      }),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "execute_claude_code",
      expect.anything(),
    );
  });

  it("keeps a non-Claude credential on execute_claude_code", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    useClaudeChatStore.setState((s) => ({
      selectedProviderCredentialId: "oa-1",
      tabMetaById: Object.fromEntries(
        Object.entries(s.tabMetaById).map(([id, tab]) => [
          id,
          { ...tab, providerKey: null },
        ]),
      ),
    }));
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invoke).toHaveBeenCalledWith(
      "execute_claude_code",
      expect.objectContaining({
        tabId: "tab-default",
        providerCredentialId: "oa-1",
      }),
    );
  });

  it("sends a stored manvi id on claude-code when the tab has none", async () => {
    localStorage.setItem("devprism:manvi-resume:/project", "manvi:ab");
    useSettingsStore.getState().setAgentBackend("claude-code");
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invokeArgs("run_native_agent").sessionId).toBe("manvi:ab");
    expect(useClaudeChatStore.getState().sessionId).toBeNull();
  });

  it("starts a tab opened with + on a fresh manvi session", async () => {
    localStorage.setItem("devprism:manvi-resume:/project", "manvi:ab");
    useSettingsStore.getState().setAgentBackend("claude-code");
    const id = useClaudeChatStore.getState().createTab();
    await useClaudeChatStore.getState().sendPrompt("hello");
    const args = invokeArgs("run_native_agent");
    expect(args.tabId).toBe(id);
    expect(args.sessionId).toBeNull();
  });

  it("does not hand a stored manvi id to cursor", async () => {
    localStorage.setItem("devprism:manvi-resume:/project", "manvi:ab");
    useSettingsStore.getState().setAgentBackend("cursor-cli");
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invoke).toHaveBeenCalledWith(
      "execute_cursor_agent",
      expect.objectContaining({ tabId: "tab-default" }),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "resume_cursor_agent",
      expect.anything(),
    );
  });

  it("does not resurrect a stored manvi id when switching onto Claude", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    localStorage.setItem("devprism:manvi-resume:/project", "manvi:ab");
    useClaudeChatStore.setState((state) => ({
      sessionId: "qwen-session",
      selectedProviderCredentialId: CLAUDE_CODE_PROVIDER_ID,
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          sessionId: "qwen-session",
          providerKey: CLAUDE_CODE_PROVIDER_ID,
          sessionProviderKey: "openai-compatible:qwen-cred",
        },
      },
      committedMessagesByTabId: {
        ...state.committedMessagesByTabId,
        "tab-default": [
          {
            type: "user",
            message: {
              content: [{ type: "text", text: "Old DS question" }],
            },
          },
          {
            type: "assistant",
            message: {
              content: [{ type: "text", text: "Old DS answer" }],
            },
          },
        ],
      },
    }));

    await useClaudeChatStore.getState().sendPrompt("Use Claude now");

    const first = invokeArgs("run_native_agent");
    expect(first.sessionId).toBeNull();
    expect(first.prompt).toContain("[Provider switch context]");
    expect(first.prompt).toContain("Old DS question");
    expect(localStorage.getItem("devprism:manvi-resume:/project")).toBe(
      "manvi:ab",
    );

    useClaudeChatStore.setState((state) => ({
      isStreaming: false,
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          isStreaming: false,
          error: null,
        },
      },
    }));
    vi.mocked(invoke).mockClear();

    await useClaudeChatStore.getState().sendPrompt("second");
    expect(invokeArgs("run_native_agent").sessionId).toBeNull();
    expect(localStorage.getItem("devprism:manvi-resume:/project")).toBe(
      "manvi:ab",
    );
  });

  it("does not resume cursor from a manvi session id", async () => {
    useSettingsStore.getState().setAgentBackend("cursor-cli");
    localStorage.setItem("devprism:manvi-resume:/project", "manvi:ab");
    useClaudeChatStore.setState((state) => ({
      sessionId: "manvi:ab",
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          sessionId: "manvi:ab",
        },
      },
      committedMessagesByTabId: {
        ...state.committedMessagesByTabId,
        "tab-default": [
          {
            type: "user",
            message: {
              content: [{ type: "text", text: "earlier manvi turn" }],
            },
          },
        ],
      },
    }));

    await useClaudeChatStore.getState().sendPrompt("continue in cursor");

    expect(invoke).toHaveBeenCalledWith(
      "execute_cursor_agent",
      expect.objectContaining({ tabId: "tab-default" }),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "resume_cursor_agent",
      expect.anything(),
    );
    const prompt = invokeArgs("execute_cursor_agent").prompt as string;
    expect(prompt).toContain("[Provider switch context]");
    expect(prompt).toContain("earlier manvi turn");
    expect(useClaudeChatStore.getState().sessionId).toBeNull();
    expect(localStorage.getItem("devprism:manvi-resume:/project")).toBe(
      "manvi:ab",
    );
  });

  it("does not resume the claude cli from a manvi session id", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    useClaudeChatStore.setState((state) => ({
      sessionId: "manvi:ab",
      selectedProviderCredentialId: "qwen-cred",
      tabMetaById: {
        ...state.tabMetaById,
        "tab-default": {
          ...state.tabMetaById["tab-default"],
          sessionId: "manvi:ab",
          providerKey: "openai-compatible:qwen-cred",
        },
      },
      committedMessagesByTabId: {
        ...state.committedMessagesByTabId,
        "tab-default": [
          {
            type: "user",
            message: {
              content: [{ type: "text", text: "earlier manvi turn" }],
            },
          },
        ],
      },
    }));

    await useClaudeChatStore.getState().sendPrompt("continue with qwen");

    expect(invoke).toHaveBeenCalledWith(
      "execute_claude_code",
      expect.objectContaining({
        tabId: "tab-default",
        providerCredentialId: "qwen-cred",
      }),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "resume_claude_code",
      expect.anything(),
    );
    const prompt = invokeArgs("execute_claude_code").prompt as string;
    expect(prompt).toContain("[Provider switch context]");
    expect(prompt).toContain("earlier manvi turn");
    expect(useClaudeChatStore.getState().sessionId).toBeNull();
  });

  it("does not resume a stored manvi id after newSession", async () => {
    localStorage.setItem("devprism:manvi-resume:/project", "manvi:ab");
    useSettingsStore.getState().setAgentBackend("claude-code");
    useClaudeChatStore.getState().newSession();
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invokeArgs("run_native_agent").sessionId).toBeNull();
    expect(localStorage.getItem("devprism:manvi-resume:/project")).toBeNull();
  });

  it("sends opusplan as the cache key, not a catalogue id", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    useClaudeChatStore.setState({ selectedModel: "opusplan" });
    await useClaudeChatStore.getState().sendPrompt("hello");
    expect(invokeArgs("run_native_agent").model).toBe("opusplan");
  });

  it("stops a manvi claude tab with one native stop", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    await stopStreamingTab("tab-default");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("stop_native_agent", {
      tabId: "tab-default",
    });
  });

  it("stops an openai-compatible claude tab with the cli cancel", async () => {
    useSettingsStore.getState().setAgentBackend("claude-code");
    useClaudeChatStore.setState((s) => ({
      tabMetaById: {
        ...s.tabMetaById,
        "tab-default": {
          ...s.tabMetaById["tab-default"],
          providerKey: "openai-compatible:oa-1",
        },
      },
    }));
    await stopStreamingTab("tab-default");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("cancel_claude_execution", {
      tabId: "tab-default",
    });
  });

  it("stops cursor with the cursor cancel only", async () => {
    useSettingsStore.getState().setAgentBackend("cursor-cli");
    await stopStreamingTab("tab-default");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("cancel_cursor_agent", {
      tabId: "tab-default",
    });
  });
});
