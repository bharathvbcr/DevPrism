import { type memo, type ReactNode, useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditorToolbar } from "@/components/workspace/editor/editor-toolbar";
import { useProjectFilesMeta } from "@/stores/document-selectors";
import {
  clearPdfBytesCache,
  type ProjectFile,
  useDocumentStore,
} from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

const { renderCounts, instrumentComponent } = vi.hoisted(() => {
  const reactMemoType = Symbol.for("react.memo");
  const counts = {
    sidebar: 0,
    pdfPreview: 0,
    pdfViewer: 0,
    chatComposer: 0,
    spaceQuickActions: 0,
    latexEditor: 0,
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

    const WrappedUnmemoized = function InstrumentedUnmemoized(
      props: Record<string, unknown>,
    ) {
      counts[counterKey] += 1;
      return Original(props);
    };
    return { ...mod, [exportName]: WrappedUnmemoized };
  }

  return {
    renderCounts: counts,
    instrumentComponent: instrument,
  };
});

vi.mock("@/components/workspace/sidebar", async (importOriginal) => {
  const [{ memo: reactMemo }, mod] = await Promise.all([
    import("react"),
    importOriginal<typeof import("@/components/workspace/sidebar")>(),
  ]);
  return instrumentComponent(mod, "Sidebar", "sidebar", reactMemo);
});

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
  return instrumentComponent(mod, "PdfViewer", "pdfViewer", reactMemo);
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

vi.mock(
  "@/components/workspace/editor/latex-editor",
  async (importOriginal) => {
    const [{ memo: reactMemo }, mod] = await Promise.all([
      import("react"),
      importOriginal<
        typeof import("@/components/workspace/editor/latex-editor")
      >(),
    ]);
    return instrumentComponent(mod, "LatexEditor", "latexEditor", reactMemo);
  },
);

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => []),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "1.4.0"),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  })),
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
  tempDir: vi.fn(async () => "/tmp"),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  exists: vi.fn(async () => true),
  remove: vi.fn(),
  readFile: vi.fn(async () => new Uint8Array()),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
  open: vi.fn(),
}));

vi.mock("@/lib/tauri/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/fs")>();
  return {
    ...actual,
    deleteFileFromDisk: vi.fn(async () => undefined),
    renameFileOnDisk: vi.fn(async () => undefined),
    writeTexFileContent: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
    getPageText: vi.fn(async () => ({ blocks: [] })),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getCachedDocument: vi.fn(() => null),
  getOrOpenDocument: vi.fn(async () => ({
    docId: 1,
    pageSizes: [[612, 792]],
  })),
  clearDocCache: vi.fn(),
}));

vi.mock("@/lib/compile-orchestrator", () => ({
  runCompile: vi.fn(async () => undefined),
  compileActiveProject: vi.fn(async () => undefined),
}));

import { ChatComposer } from "@/components/claude-chat/chat-composer";
import { LatexEditor } from "@/components/workspace/editor/latex-editor";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { Sidebar } from "@/components/workspace/sidebar";
import { SpaceQuickActions } from "@/components/workspace/space-quick-actions";

const DUMMY_PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

function makeFile(
  overrides: Partial<ProjectFile> & { id: string },
): ProjectFile {
  const name = overrides.name ?? overrides.id.split("/").pop() ?? overrides.id;
  return {
    id: overrides.id,
    name,
    relativePath: overrides.relativePath ?? overrides.id,
    absolutePath: overrides.absolutePath ?? `/tmp/project/${overrides.id}`,
    type: overrides.type ?? "tex",
    content:
      overrides.content ??
      "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n",
    isDirty: overrides.isDirty ?? false,
    fileSize: overrides.fileSize,
  };
}

function seedProject(files: ProjectFile[], activeFileId = files[0]?.id ?? "") {
  clearPdfBytesCache();
  useSettingsStore.setState({ autoCompile: false });
  useDocumentStore.setState({
    projectRoot: "/tmp/project",
    files,
    folders: [],
    activeFileId,
    cursorPosition: 0,
    selectionRange: null,
    jumpToPosition: null,
    revealRequest: null,
    compileError: null,
    isCompiling: false,
    isSaving: false,
    initialized: true,
    contentGeneration: 1,
    lastEditedFileId: null,
    compileErrorCache: new Map(),
    lastCompiledGenerations: new Map(),
    compiledPageCounts: new Map(),
    forwardSyncPulse: null,
  });
}

describe("Selector narrowing and cursor update isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    renderCounts.sidebar = 0;
    renderCounts.pdfPreview = 0;
    renderCounts.pdfViewer = 0;
    renderCounts.chatComposer = 0;
    renderCounts.spaceQuickActions = 0;
    renderCounts.latexEditor = 0;

    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    if (typeof globalThis.IntersectionObserver === "undefined") {
      globalThis.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof IntersectionObserver;
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    clearPdfBytesCache();
  });

  it("keeps useProjectFilesMeta reference stable across content-only updates and updates on structural file changes", () => {
    const mainTex = makeFile({ id: "main.tex" });
    const chapterTex = makeFile({
      id: "chapters/ch1.tex",
      content: "\\section{Intro}\nOriginal text",
    });
    seedProject([mainTex, chapterTex], "chapters/ch1.tex");

    const snapshots: ReturnType<typeof useProjectFilesMeta>[] = [];
    let renderCount = 0;

    function MetaProbe() {
      renderCount += 1;
      const meta = useProjectFilesMeta();
      snapshots.push(meta);
      return <div data-testid="meta-count">{meta.length}</div>;
    }

    render(<MetaProbe />);
    expect(renderCount).toBe(1);
    const initialRef = snapshots[snapshots.length - 1];

    // Content-only edits must not re-render or allocate a new metadata array
    act(() => {
      useDocumentStore
        .getState()
        .updateFileContent("chapters/ch1.tex", "\\section{Intro}\nUpdated 1");
      useDocumentStore
        .getState()
        .updateFileContent("chapters/ch1.tex", "\\section{Intro}\nUpdated 2");
    });

    expect(renderCount).toBe(1);
    expect(snapshots[snapshots.length - 1]).toBe(initialRef);

    // Structural change (addFile) updates immediately
    act(() => {
      useDocumentStore.getState().addFile({
        name: "appendix.tex",
        relativePath: "appendix.tex",
        absolutePath: "/tmp/project/appendix.tex",
        type: "tex",
        content: "\\section{Appendix}",
      });
    });

    expect(renderCount).toBe(2);
    expect(snapshots[snapshots.length - 1]).not.toBe(initialRef);
    expect(snapshots[snapshots.length - 1].map((f) => f.id)).toContain(
      "appendix.tex",
    );
  });

  it("does not re-render Sidebar (Files tab), PdfPreview, PdfViewer, ChatComposer, or closed SpaceQuickActions on updateFileContent", () => {
    const mainTex = makeFile({
      id: "main.tex",
      content:
        "\\documentclass{article}\n\\begin{document}\n\\input{chapters/ch1}\n\\end{document}\n",
    });
    const chapterTex = makeFile({
      id: "chapters/ch1.tex",
      content: "\\section{Chapter 1}\nInitial paragraph.",
    });
    seedProject([mainTex, chapterTex], "chapters/ch1.tex");
    useDocumentStore.getState().setPdfData(DUMMY_PDF, "main.tex", 1);

    // Verify PdfViewer is wrapped in React.memo
    expect((PdfViewer as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for("react.memo"),
    );

    const actions = [
      {
        id: "review",
        label: "Review draft",
        title: "Review this draft",
        prompt: "Review this draft",
      },
    ];

    render(
      <TooltipProvider>
        <Sidebar section="files" />
        <PdfPreview />
        <PdfViewer data={DUMMY_PDF} scale={1} rootFileId="main.tex" />
        <ChatComposer isOpen={true} />
        <SpaceQuickActions actions={actions} />
      </TooltipProvider>,
    );

    const baseline = { ...renderCounts };

    // Simulate typing in the chapter file multiple times
    act(() => {
      for (let i = 1; i <= 5; i++) {
        useDocumentStore
          .getState()
          .updateFileContent(
            "chapters/ch1.tex",
            `\\section{Chapter 1}\nTyping revision ${i}.`,
          );
      }
    });

    expect(renderCounts.sidebar).toBe(baseline.sidebar);
    expect(renderCounts.pdfPreview).toBe(baseline.pdfPreview);
    expect(renderCounts.pdfViewer).toBe(baseline.pdfViewer);
    expect(renderCounts.chatComposer).toBe(baseline.chatComposer);
    expect(renderCounts.spaceQuickActions).toBe(baseline.spaceQuickActions);
  });

  it("does not re-render top-level Sidebar or LatexEditor on rapid cursor moves", () => {
    const mainTex = makeFile({
      id: "main.tex",
      content:
        "\\documentclass{article}\n\\begin{document}\nLine 1\nLine 2\nLine 3\n\\end{document}\n",
    });
    seedProject([mainTex], "main.tex");

    render(
      <TooltipProvider>
        <Sidebar section="files" />
        <LatexEditor />
      </TooltipProvider>,
    );

    const baseline = { ...renderCounts };

    act(() => {
      for (let pos = 1; pos <= 20; pos++) {
        useDocumentStore.getState().setCursorPosition(pos);
      }
    });

    expect(renderCounts.sidebar).toBe(baseline.sidebar);
    expect(renderCounts.latexEditor).toBe(baseline.latexEditor);
  });

  it("updates Sidebar, ChatComposer, and EditorToolbar immediately when files are added, renamed, or deleted", async () => {
    const mainTex = makeFile({ id: "main.tex" });
    seedProject([mainTex], "main.tex");

    function ToolbarHarness() {
      const editorViewRef = useRef(null);
      return <EditorToolbar editorView={editorViewRef} fileType="tex" />;
    }

    render(
      <TooltipProvider>
        <div data-testid="sidebar-root">
          <Sidebar section="files" />
        </div>
        <div data-testid="composer-root">
          <ChatComposer isOpen={true} />
        </div>
        <div data-testid="toolbar-root">
          <ToolbarHarness />
        </div>
      </TooltipProvider>,
    );

    const sidebarRoot = screen.getByTestId("sidebar-root");
    const composerRoot = screen.getByTestId("composer-root");
    const toolbarRoot = screen.getByTestId("toolbar-root");

    expect(sidebarRoot).toHaveTextContent("main.tex");
    expect(toolbarRoot).toHaveTextContent("main.tex");

    // Add a new file -> Sidebar, EditorToolbar (active file), and ChatComposer @ mentions see it immediately
    act(() => {
      useDocumentStore.getState().addFile({
        name: "notes.tex",
        relativePath: "notes.tex",
        absolutePath: "/tmp/project/notes.tex",
        type: "tex",
        content: "\\section{Notes}",
      });
    });

    expect(sidebarRoot).toHaveTextContent("notes.tex");
    expect(toolbarRoot).toHaveTextContent("notes.tex");

    const textarea = composerRoot.querySelector("textarea");
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, {
      target: { value: "@notes", selectionStart: 6 },
    });
    expect(composerRoot).toHaveTextContent("notes.tex");

    // Rename main.tex -> paper.tex (and activate it) -> Sidebar and EditorToolbar update immediately
    await act(async () => {
      useDocumentStore.getState().setActiveFile("main.tex");
      await useDocumentStore.getState().renameFile("main.tex", "paper.tex");
    });

    expect(sidebarRoot).toHaveTextContent("paper.tex");
    expect(toolbarRoot).toHaveTextContent("paper.tex");
    expect(sidebarRoot).not.toHaveTextContent("main.tex");

    // Delete notes.tex -> Sidebar and ChatComposer @ mentions remove it immediately
    await act(async () => {
      await useDocumentStore.getState().deleteFile("notes.tex");
    });

    expect(sidebarRoot).not.toHaveTextContent("notes.tex");
    expect(composerRoot).not.toHaveTextContent("notes.tex");
  });
});
