import type { ReactNode, memo } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  act,
  cleanup,
} from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import {
  useDocumentStore,
  resolveTexRoot,
  clearPdfBytesCache,
  getFileContent,
  isFileDirty,
  type ProjectFile,
} from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useCommentsStore } from "@/stores/comments-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar, sidebarTreeBuilder } from "@/components/workspace/sidebar";
import {
  LatexEditor,
  clearEditorStateCache,
} from "@/components/workspace/editor/latex-editor";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { ChatComposer } from "@/components/claude-chat/chat-composer";
import { SpaceQuickActions } from "@/components/workspace/space-quick-actions";
import { synctexEdit } from "@/lib/latex-compiler";
import { writeTextFile } from "@tauri-apps/plugin-fs";

// ─── Component render instrumentation (preserves React.memo) ────────────────

const { renderCounts, pdfViewerLatestProps, instrumentComponent } = vi.hoisted(
  () => {
    const reactMemoType = Symbol.for("react.memo");
    const counts = {
      sidebar: 0,
      editor: 0,
      pdfPreview: 0,
      pdfViewer: 0,
      chatComposer: 0,
      spaceQuickActions: 0,
    };
    const latestPdfViewer: {
      props: {
        onTextClick?: (text: string) => void;
        onSynctexClick?: (page: number, x: number, y: number) => void;
      } | null;
    } = { props: null };

    function instrument<T extends Record<string, unknown>>(
      mod: T,
      exportName: keyof T,
      counterKey: keyof typeof counts,
      memoFn: typeof memo,
      onProps?: (props: Record<string, unknown>) => void,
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
          onProps?.(props);
          return Inner(props);
        });
        return { ...mod, [exportName]: Wrapped };
      }

      const WrappedUnmemoized = function InstrumentedUnmemoized(
        props: Record<string, unknown>,
      ) {
        counts[counterKey] += 1;
        onProps?.(props);
        return Original(props);
      };
      return { ...mod, [exportName]: WrappedUnmemoized };
    }

    return {
      renderCounts: counts,
      pdfViewerLatestProps: latestPdfViewer,
      instrumentComponent: instrument,
    };
  },
);

vi.mock("@/components/workspace/sidebar", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<typeof import("@/components/workspace/sidebar")>(),
  ]);
  return instrumentComponent(mod, "Sidebar", "sidebar", reactMemo);
});

vi.mock(
  "@/components/workspace/editor/latex-editor",
  async (importOriginal) => {
    const [{ memo: reactMemo }, mod] = await Promise.all([
      import("react"),
      importOriginal<
        typeof import("@/components/workspace/editor/latex-editor")
      >(),
    ]);
    return instrumentComponent(mod, "LatexEditor", "editor", reactMemo);
  },
);

vi.mock(
  "@/components/workspace/preview/pdf-preview",
  async (importOriginal) => {
    const [{ memo: reactMemo }, mod] = await Promise.all([
      import("react"),
      importOriginal<
        typeof import("@/components/workspace/preview/pdf-preview")
      >(),
    ]);
    return instrumentComponent(mod, "PdfPreview", "pdfPreview", reactMemo);
  },
);

vi.mock("@/components/workspace/preview/pdf-viewer", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<
      typeof import("@/components/workspace/preview/pdf-viewer")
    >(),
  ]);
  return instrumentComponent(
    mod,
    "PdfViewer",
    "pdfViewer",
    reactMemo,
    (props) => {
      pdfViewerLatestProps.props = props as {
        onTextClick?: (text: string) => void;
        onSynctexClick?: (page: number, x: number, y: number) => void;
      };
    },
  );
});

vi.mock("@/components/claude-chat/chat-composer", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<typeof import("@/components/claude-chat/chat-composer")>(),
  ]);
  return instrumentComponent(mod, "ChatComposer", "chatComposer", reactMemo);
});

vi.mock(
  "@/components/workspace/space-quick-actions",
  async (importOriginal) => {
    const [{ memo: reactMemo }, mod] = await Promise.all([
      import("react"),
      importOriginal<
        typeof import("@/components/workspace/space-quick-actions")
      >(),
    ]);
    return instrumentComponent(
      mod,
      "SpaceQuickActions",
      "spaceQuickActions",
      reactMemo,
    );
  },
);

// ─── Tauri & environment mocks ──────────────────────────────────────────────

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "detect_editors") return [];
    if (cmd === "list_directory_tree") return [];
    return null;
  }),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("1.4.0"),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  }),
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
  tempDir: vi.fn(async () => "/tmp"),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(async () => undefined),
  writeTextFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  exists: vi.fn(async () => true),
  remove: vi.fn(async () => undefined),
  readFile: vi.fn(async () => new Uint8Array()),
  readTextFile: vi.fn(async () => ""),
  stat: vi.fn(async () => ({ size: 100 })),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
  open: vi.fn(),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    openDocument: vi.fn().mockResolvedValue({ docId: 1, pageCount: 1 }),
    closeDocument: vi.fn().mockResolvedValue(undefined),
    getPageSizes: vi.fn().mockResolvedValue([[612, 792]]),
    renderPage: vi.fn().mockResolvedValue(null),
    getPageText: vi.fn().mockResolvedValue({ blocks: [] }),
    searchText: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getCachedDocument: vi.fn(() => null),
  getOrOpenDocument: vi.fn().mockResolvedValue({
    docId: 1,
    pageCount: 1,
    pageSizes: [[612, 792]],
  }),
  releaseDocument: vi.fn(),
}));

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: vi.fn(() => false),
  autocompleteLatex: vi.fn().mockResolvedValue(""),
  fixLintError: vi.fn().mockResolvedValue(""),
  explainCompileErrorsStream: vi.fn(),
  summarizeSection: vi.fn().mockResolvedValue("Summary"),
  suggestNextActions: vi.fn().mockResolvedValue([]),
  expandSearchTerms: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/hooks/use-embedding-ready", () => ({
  useEmbeddingReady: vi.fn(() => ({
    enabled: false,
    ready: false,
    loading: false,
  })),
}));

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("@/lib/latex-compiler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/latex-compiler")>();
  return {
    ...actual,
    synctexEdit: vi.fn(async () => null),
  };
});

vi.mock("@/lib/backend-availability", () => ({
  useBackendAvailability: vi.fn(() => ({
    status: "available",
    checking: false,
    refresh: vi.fn(),
  })),
}));

const DUMMY_PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

const SAMPLE_TEX = [
  "\\documentclass{article}",
  "\\begin{document}",
  "\\section{Introduction}",
  "Welcome to DevPrism.",
  "\\subsection{Background}",
  "Some background details here.",
  "\\section{Conclusion}",
  "Final remarks.",
  "\\end{document}",
  "",
].join("\n");

function makeSampleFiles(): ProjectFile[] {
  return [
    {
      id: "main.tex",
      name: "main.tex",
      relativePath: "main.tex",
      absolutePath: "/workspace/project/main.tex",
      content: SAMPLE_TEX,
      type: "tex",
      isDirty: false,
    },
    {
      id: "chapters/ch1.tex",
      name: "ch1.tex",
      relativePath: "chapters/ch1.tex",
      absolutePath: "/workspace/project/chapters/ch1.tex",
      content: "% !TEX root = ../main.tex\n\\section{Chapter One}\nHello.\n",
      type: "tex",
      isDirty: false,
    },
  ];
}

function seedStore() {
  clearEditorStateCache();
  clearPdfBytesCache();
  pdfViewerLatestProps.props = null;
  renderCounts.sidebar = 0;
  renderCounts.editor = 0;
  renderCounts.pdfPreview = 0;
  renderCounts.pdfViewer = 0;
  renderCounts.chatComposer = 0;
  renderCounts.spaceQuickActions = 0;

  useSettingsStore.setState({
    vimMode: false,
    spellCheck: false,
    aiAssistEnabled: false,
    aiGrammarHints: false,
    aiPredictiveText: false,
    aiPredictiveActions: false,
    aiLintFix: false,
    aiSummarize: false,
    aiSemanticSearch: false,
    aiSnippetFill: false,
    autoCompile: false,
  });
  useCommentsStore.setState({
    comments: [],
  });
  useDocumentStore.setState({
    projectRoot: "/workspace/project",
    files: makeSampleFiles(),
    folders: ["chapters"],
    activeFileId: "main.tex",
    cursorPosition: 0,
    contentGeneration: 0,
    lastEditedFileId: null,
    pdfRevision: 0,
    isCompiling: false,
    compileError: null,
    jumpToPosition: null,
  });
  useDocumentStore.getState().setPdfData(DUMMY_PDF, "main.tex");
}

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof globalThis.IntersectionObserver === "undefined") {
    globalThis.IntersectionObserver = class {
      root = null;
      rootMargin = "";
      scrollMargin = "";
      thresholds = [];
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  vi.clearAllMocks();
  seedStore();
});

afterEach(() => {
  cleanup();
});

describe("Document store metadata/content split — render isolation", () => {
  it("causes zero re-renders of Sidebar (Files tab), LatexEditor, PdfPreview, and PdfViewer across 20 setCursorPosition calls", async () => {
    const noop = () => {};

    render(
      <TooltipProvider>
        <Sidebar section="files" />
        <LatexEditor />
        <PdfPreview />
        <PdfViewer
          data={DUMMY_PDF}
          rootFileId="main.tex"
          scale={1}
          onTextClick={noop}
          onSynctexClick={noop}
        />
      </TooltipProvider>,
    );

    // Flush any initial mount microtasks (e.g. getVersion, detect_editors)
    await act(async () => {
      await Promise.resolve();
    });

    const baseline = { ...renderCounts };

    act(() => {
      for (let i = 1; i <= 20; i += 1) {
        useDocumentStore.getState().setCursorPosition(i * 5);
      }
    });

    expect(renderCounts.sidebar - baseline.sidebar).toBe(0);
    expect(renderCounts.editor - baseline.editor).toBe(0);
    expect(renderCounts.pdfPreview - baseline.pdfPreview).toBe(0);
    expect(renderCounts.pdfViewer - baseline.pdfViewer).toBe(0);
  });

  it("causes zero re-renders of Sidebar (Files tab), PdfPreview, PdfViewer, ChatComposer, and closed SpaceQuickActions and zero buildFileTree calls across 10 updateFileContent calls", async () => {
    const buildTreeSpy = vi.spyOn(sidebarTreeBuilder, "buildFileTree");
    const noop = () => {};

    render(
      <TooltipProvider>
        <Sidebar section="files" />
        <PdfPreview />
        <PdfViewer
          data={DUMMY_PDF}
          rootFileId="main.tex"
          scale={1}
          onTextClick={noop}
          onSynctexClick={noop}
        />
        <ChatComposer isOpen={true} />
        <SpaceQuickActions
          actions={[
            {
              id: "review",
              label: "Review document",
              title: "Review document",
              prompt: "Review this document.",
            },
          ]}
        />
      </TooltipProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const baseline = { ...renderCounts };
    const baselineFilesRef = useDocumentStore.getState().files;
    buildTreeSpy.mockClear();

    act(() => {
      for (let i = 1; i <= 10; i += 1) {
        useDocumentStore
          .getState()
          .updateFileContent("main.tex", `${SAMPLE_TEX}% edit ${i}\n`);
      }
    });

    // Metadata array reference stays identical across content edits
    expect(useDocumentStore.getState().files).toBe(baselineFilesRef);

    // Zero re-renders for all 5 components
    expect(renderCounts.sidebar - baseline.sidebar).toBe(0);
    expect(renderCounts.pdfPreview - baseline.pdfPreview).toBe(0);
    expect(renderCounts.pdfViewer - baseline.pdfViewer).toBe(0);
    expect(renderCounts.chatComposer - baseline.chatComposer).toBe(0);
    expect(renderCounts.spaceQuickActions - baseline.spaceQuickActions).toBe(0);

    // Zero buildFileTree recalculations
    expect(buildTreeSpy).toHaveBeenCalledTimes(0);

    buildTreeSpy.mockRestore();
  });
});

describe("Outline tab functional behavior", () => {
  it("renders headings when Outline tab is active, highlights active section on cursor move, and jumps to exact offset on click", () => {
    render(
      <TooltipProvider>
        <Sidebar section="outline" />
      </TooltipProvider>,
    );

    const introBtn = screen.getByRole("button", { name: /^Introduction/i });
    const bgBtn = screen.getByRole("button", { name: /^Background/i });
    const conclusionBtn = screen.getByRole("button", { name: /^Conclusion/i });

    expect(introBtn).toBeTruthy();
    expect(bgBtn).toBeTruthy();
    expect(conclusionBtn).toBeTruthy();

    // Move cursor into the Background subsection
    const bgOffset = SAMPLE_TEX.indexOf("\\subsection{Background}");
    act(() => {
      useDocumentStore.getState().setCursorPosition(bgOffset + 5);
    });

    expect(bgBtn.getAttribute("aria-current")).toBe("location");
    expect(introBtn.getAttribute("aria-current")).toBeNull();

    // Move cursor into Conclusion
    const conclusionOffset = SAMPLE_TEX.indexOf("\\section{Conclusion}");
    act(() => {
      useDocumentStore.getState().setCursorPosition(conclusionOffset + 4);
    });

    expect(conclusionBtn.getAttribute("aria-current")).toBe("location");
    expect(bgBtn.getAttribute("aria-current")).toBeNull();

    // Click Introduction heading and verify jump offset
    fireEvent.click(introBtn);
    const expectedIntroOffset = SAMPLE_TEX.indexOf("\\section{Introduction}");
    expect(useDocumentStore.getState().jumpToPosition).toBe(
      expectedIntroOffset,
    );
  });
});

describe("Functional parity after metadata/content split", () => {
  it("saveAllFiles writes dirty fileContents, clears dirtyFileIds, and keeps files metadata references stable", async () => {
    const initialFiles = useDocumentStore.getState().files;
    const initialMainMeta = initialFiles[0];

    useDocumentStore
      .getState()
      .updateFileContent("main.tex", `${SAMPLE_TEX}% saved edit\n`);

    expect(isFileDirty(useDocumentStore.getState(), "main.tex")).toBe(true);
    expect(useDocumentStore.getState().files).toBe(initialFiles);
    expect(useDocumentStore.getState().files[0]).toBe(initialMainMeta);

    await useDocumentStore.getState().saveAllFiles();

    expect(writeTextFile).toHaveBeenCalledTimes(1);
    expect(isFileDirty(useDocumentStore.getState(), "main.tex")).toBe(false);
    expect(useDocumentStore.getState().files).toBe(initialFiles);
    expect(useDocumentStore.getState().files[0]).toBe(initialMainMeta);
    expect(getFileContent(useDocumentStore.getState(), "main.tex")).toContain(
      "% saved edit",
    );
  });

  it("resolveTexRoot resolves % !TEX root and \\documentclass against updated fileContents", () => {
    const state = useDocumentStore.getState();
    expect(
      resolveTexRoot("chapters/ch1.tex", state.files, state.fileContents),
    ).toBe("main.tex");

    // Update chapter 1 to remove magic comment — should still fall back to main.tex via \documentclass
    useDocumentStore
      .getState()
      .updateFileContent("chapters/ch1.tex", "\\section{Updated Chapter}\n");

    const updated = useDocumentStore.getState();
    expect(
      resolveTexRoot("chapters/ch1.tex", updated.files, updated.fileContents),
    ).toBe("main.tex");

    // Calling without explicit fileContents argument still works via live getters
    expect(resolveTexRoot("chapters/ch1.tex", updated.files)).toBe("main.tex");
  });

  it("dispatches comments:active-set directly from LatexEditor selection changes without re-rendering LatexEditor", async () => {
    const targetPhrase = "Welcome to DevPrism.";
    const fromOffset = SAMPLE_TEX.indexOf(targetPhrase);
    const toOffset = fromOffset + targetPhrase.length;

    const dispatched: Array<string | null> = [];
    const onActiveSet = (e: Event) => {
      const detail = (e as CustomEvent<{ id: string | null }>).detail;
      dispatched.push(detail.id);
    };
    window.addEventListener("comments:active-set", onActiveSet);

    const { container } = render(
      <TooltipProvider>
        <LatexEditor />
      </TooltipProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Populate comments after LatexEditor's initial projectRoot load() resolves
    act(() => {
      useCommentsStore.setState({
        comments: [
          {
            id: "comment-1",
            file_path: "main.tex",
            anchor: {
              char_start: fromOffset,
              char_end: toOffset,
              line_start: 4,
              line_end: 4,
              quoted_text: targetPhrase,
            },
            type: "comment",
            author: "user",
            comment: "Check phrasing",
            proposed_replacement: null,
            status: "open",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            replies: [],
          },
        ],
      });
    });

    const baselineRenders = renderCounts.editor;
    // Clear any initial mount/comment-sync dispatch so we assert only selection-driven events
    dispatched.length = 0;
    const cmEditorEl = container.querySelector(".cm-editor") as HTMLElement;
    const cmView = cmEditorEl ? EditorView.findFromDOM(cmEditorEl) : null;

    expect(cmView).toBeTruthy();

    act(() => {
      // Move cursor inside comment anchor
      cmView!.dispatch({ selection: { anchor: fromOffset + 3 } });
      // Move cursor again inside same comment anchor (should not duplicate event)
      cmView!.dispatch({ selection: { anchor: fromOffset + 6 } });
      // Move cursor outside comment anchor
      cmView!.dispatch({ selection: { anchor: 0 } });
    });

    window.removeEventListener("comments:active-set", onActiveSet);

    expect(dispatched).toEqual(["comment-1", null]);
    expect(renderCounts.editor - baselineRenders).toBe(0);
  });

  it("PdfPreview handleTextClick and handleSynctexClick read fresh fileContents imperatively", async () => {
    render(
      <TooltipProvider>
        <PdfPreview />
      </TooltipProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(pdfViewerLatestProps.props?.onTextClick).toBeTypeOf("function");
    expect(pdfViewerLatestProps.props?.onSynctexClick).toBeTypeOf("function");

    // Edit main.tex after PdfPreview mounted (without re-rendering PdfPreview)
    const edited = [
      "\\documentclass{article}",
      "\\begin{document}",
      "\\section{Introduction}",
      "Unique freshly edited sentence.",
      "\\end{document}",
      "",
    ].join("\n");

    act(() => {
      useDocumentStore.getState().updateFileContent("main.tex", edited);
    });

    // 1. handleTextClick should find the freshly edited text
    act(() => {
      pdfViewerLatestProps.props!.onTextClick!(
        "Unique freshly edited sentence",
      );
    });
    expect(useDocumentStore.getState().jumpToPosition).toBe(
      edited.indexOf("Unique freshly edited sentence"),
    );

    // 2. handleSynctexClick should resolve file + line offset against fresh fileContents
    vi.mocked(synctexEdit).mockResolvedValueOnce({
      file: "main.tex",
      line: 4,
      column: 0,
    });

    await act(async () => {
      await pdfViewerLatestProps.props!.onSynctexClick!(1, 100, 200);
    });

    expect(synctexEdit).toHaveBeenCalledTimes(1);
    expect(useDocumentStore.getState().jumpToPosition).toBe(
      edited.indexOf("Unique freshly edited sentence."),
    );
  });
});
