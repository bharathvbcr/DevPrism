import React, { Profiler } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, screen, cleanup } from "@testing-library/react";

// Mock Tauri & MuPDF modules before importing stores/components
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "count_project_context") return 0;
    if (cmd === "detect_editors") return [];
    if (cmd === "scan_project_folder") {
      return { files: [], directories: [] };
    }
    return null;
  }),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "1.4.0"),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  })),
}));

// Stub IntersectionObserver for PdfViewer in jsdom
if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = class IntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [];
  } as unknown as typeof IntersectionObserver;
}

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  exists: vi.fn(async () => true),
  readFile: vi.fn(async () => new Uint8Array()),
  rename: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(async () => ({ pageCount: 1, pages: [] })),
    renderPage: vi.fn(async () => null),
  })),
  resetMupdfClient: vi.fn(),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getOrOpenDocument: vi.fn(async () => ({
    pageCount: 1,
    getPageSize: async () => ({ width: 612, height: 792 }),
    renderPage: async () => null,
    getPageText: async () => [],
  })),
  clearDocCache: vi.fn(async () => {}),
}));

vi.mock("@/lib/tauri/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/fs")>();
  return {
    ...actual,
    scanProjectFolder: vi.fn(async () => ({ files: [], folders: [] })),
    readTexFileContent: vi.fn(async () => ""),
    writeTexFileContent: vi.fn(async () => {}),
  };
});

import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import {
  useDocumentStore,
  clearPdfBytesCache,
  type ProjectFile,
} from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
  scanProjectFolder,
  readTexFileContent,
  writeTexFileContent,
} from "@/lib/tauri/fs";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "@/components/workspace/sidebar";
import { LatexEditor } from "@/components/workspace/editor/latex-editor";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { ChatComposer } from "@/components/claude-chat/chat-composer";
import { SpaceQuickActions } from "@/components/workspace/space-quick-actions";
import { EditorStatusBar } from "@/components/workspace/editor/editor-status-bar";
import { OutlinePanel } from "@/components/workspace/outline-panel";

function makeProjectFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  const rel = overrides.relativePath ?? "main.tex";
  return {
    id: overrides.id ?? rel,
    name: overrides.name ?? rel.split("/").pop() ?? "main.tex",
    relativePath: rel,
    absolutePath: overrides.absolutePath ?? `/proj/${rel}`,
    type: overrides.type ?? "tex",
  };
}

function seedProject(
  entries: Array<{ file: ProjectFile; content: string; isDirty?: boolean }>,
  activeFileId?: string,
) {
  documentBufferRegistry.clear();
  documentBufferRegistry.setContentGeneration(0);
  for (const entry of entries) {
    documentBufferRegistry.loadBuffer(entry.file.id, entry.content, {
      isDirty: entry.isDirty ?? false,
    });
  }
  useDocumentStore.setState({
    projectRoot: "/proj",
    initialized: true,
    files: entries.map((e) => e.file),
    folders: [],
    activeFileId: activeFileId ?? entries[0]?.file.id ?? null,
    compileError: null,
    isCompiling: false,
    pdfRevision: 0,
    jumpToPosition: null,
    selectionRange: null,
  });
}

describe("documentBufferRegistry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readTexFileContent).mockReset().mockResolvedValue("");
    vi.mocked(writeTexFileContent).mockReset().mockResolvedValue(undefined);
    vi.mocked(scanProjectFolder)
      .mockReset()
      .mockResolvedValue({ files: [], folders: [] });
    clearPdfBytesCache();
    documentBufferRegistry.clear();
    documentBufferRegistry.setContentGeneration(0);
    useEditorTabsStore.getState().resetTabs();
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: false,
      pdfDarkMode: false,
      aiCompileAssist: false,
      aiContextSuggestions: false,
      agentBackend: "claude-code",
    });
  });

  afterEach(() => {
    cleanup();
    documentBufferRegistry.clear();
  });

  describe("unit behavior and scoped subscriptions", () => {
    it("notifies only matching file content and dirty subscribers", () => {
      const mainContentCb = vi.fn();
      const otherContentCb = vi.fn();
      const mainDirtyCb = vi.fn();
      const otherDirtyCb = vi.fn();
      const anyCb = vi.fn();
      const cursorCb = vi.fn();

      const unsubs = [
        documentBufferRegistry.subscribeFileContent("main.tex", mainContentCb),
        documentBufferRegistry.subscribeFileContent(
          "other.tex",
          otherContentCb,
        ),
        documentBufferRegistry.subscribeFileDirty("main.tex", mainDirtyCb),
        documentBufferRegistry.subscribeFileDirty("other.tex", otherDirtyCb),
        documentBufferRegistry.subscribeAnyContentChange(anyCb),
        documentBufferRegistry.subscribeCursor(cursorCb),
      ];

      documentBufferRegistry.loadBuffer("main.tex", "initial");
      expect(mainContentCb).toHaveBeenCalledTimes(1);
      expect(otherContentCb).toHaveBeenCalledTimes(0);
      expect(mainDirtyCb).toHaveBeenCalledTimes(0);
      expect(anyCb).toHaveBeenCalledTimes(1);

      // Typing marks dirty once, subsequent edits do NOT re-fire dirty listener
      documentBufferRegistry.updateBuffer("main.tex", "initial a");
      expect(mainContentCb).toHaveBeenCalledTimes(2);
      expect(mainDirtyCb).toHaveBeenCalledTimes(1);
      expect(otherDirtyCb).toHaveBeenCalledTimes(0);
      expect(anyCb).toHaveBeenCalledTimes(2);

      documentBufferRegistry.updateBuffer("main.tex", "initial ab");
      expect(mainContentCb).toHaveBeenCalledTimes(3);
      expect(mainDirtyCb).toHaveBeenCalledTimes(1); // still dirty, no extra emit
      expect(otherContentCb).toHaveBeenCalledTimes(0);
      expect(anyCb).toHaveBeenCalledTimes(3);

      // Cursor movement only notifies cursor listeners
      documentBufferRegistry.setCursorPosition(5);
      expect(cursorCb).toHaveBeenCalledTimes(1);
      expect(mainContentCb).toHaveBeenCalledTimes(3);
      expect(anyCb).toHaveBeenCalledTimes(3);

      // markClean preserves dirty flag if snapshot is stale
      expect(documentBufferRegistry.markClean("main.tex", "initial a")).toBe(
        false,
      );
      expect(documentBufferRegistry.isDirty("main.tex")).toBe(true);
      expect(documentBufferRegistry.markClean("main.tex", "initial ab")).toBe(
        true,
      );
      expect(documentBufferRegistry.isDirty("main.tex")).toBe(false);
      expect(mainDirtyCb).toHaveBeenCalledTimes(2);

      for (const u of unsubs) u();
    });
  });

  describe("zero useDocumentStore notifications on hot editor paths", () => {
    it("fires zero useDocumentStore subscriber notifications on typing, programmatic edits, and cursor moves", () => {
      const mainFile = makeProjectFile({ id: "main.tex" });
      seedProject([
        {
          file: mainFile,
          content:
            "\\documentclass{article}\n\\begin{document}\nHello world\n\\end{document}\n",
        },
      ]);

      const storeListener = vi.fn();
      const unsub = useDocumentStore.subscribe(storeListener);

      try {
        const actions = useDocumentStore.getState();

        // Simulate 20 keystrokes + cursor moves
        for (let i = 0; i < 20; i++) {
          actions.updateFileContent(
            "main.tex",
            `\\documentclass{article}\n\\begin{document}\nHello world ${i}\n\\end{document}\n`,
          );
          actions.setCursorPosition(40 + i);
        }

        // Programmatic buffer mutations
        actions.setContent("Hello foo bar foo");
        actions.setCursorPosition(5);
        actions.insertAtCursor(" inserted");
        actions.replaceSelection(0, 5, "Hi");
        actions.findAndReplace("foo", "baz");

        expect(storeListener).toHaveBeenCalledTimes(0);

        // Verify registry holds the authoritative state
        expect(documentBufferRegistry.getContent("main.tex")).toBe(
          "Hi inserted baz bar foo",
        );
        expect(documentBufferRegistry.isDirty("main.tex")).toBe(true);
        expect(documentBufferRegistry.getLastEditedFileId()).toBe("main.tex");
        expect(documentBufferRegistry.getContentGeneration()).toBeGreaterThan(
          20,
        );
        // replaceSelection(0, 5, "Hi") places cursor at 0 + "Hi".length === 2
        expect(documentBufferRegistry.getCursorPosition()).toBe(2);
      } finally {
        unsub();
      }
    });
  });

  describe("zero re-renders of non-content workspace components", () => {
    it("causes zero re-renders of Sidebar, LatexEditor, PdfPreview, PdfViewer, ChatComposer, and closed SpaceQuickActions during typing and cursor moves while targeted subscribers update", async () => {
      const mainFile = makeProjectFile({ id: "main.tex" });
      const initialContent =
        "\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nHello world\n\\end{document}\n";
      seedProject([{ file: mainFile, content: initialContent }]);

      const pdfBytes = new Uint8Array([37, 80, 68, 70]); // "%PDF"
      const quickActions = [
        {
          id: "summarize",
          title: "Summarize",
          label: "Summarize",
          prompt: "Summarize",
        },
      ];
      const noop = () => {};

      const renderCounts: Record<string, number> = {
        Sidebar: 0,
        LatexEditor: 0,
        PdfPreview: 0,
        PdfViewer: 0,
        ChatComposer: 0,
        SpaceQuickActions: 0,
        EditorStatusBar: 0,
        OutlinePanel: 0,
      };

      const onRender =
        (name: keyof typeof renderCounts): React.ProfilerOnRenderCallback =>
        () => {
          renderCounts[name] += 1;
        };

      // Invoke Sidebar and LatexEditor on the wrapper fiber so we count
      // executions of Sidebar / LatexEditor themselves without counting
      // independent leaf child updates (FileDirtyIndicator, EditorStatusBar).
      const TrackedSidebar = () => {
        renderCounts.Sidebar += 1;
        return Sidebar({ section: "files", onSectionChange: noop });
      };
      const TrackedLatexEditor = () => {
        renderCounts.LatexEditor += 1;
        return LatexEditor();
      };

      render(
        <TooltipProvider>
          <TrackedSidebar />
          <TrackedLatexEditor />
          <Profiler id="PdfPreview" onRender={onRender("PdfPreview")}>
            <PdfPreview />
          </Profiler>
          <Profiler id="PdfViewer" onRender={onRender("PdfViewer")}>
            <PdfViewer data={pdfBytes} scale={1} rootFileId="main.tex" />
          </Profiler>
          <Profiler id="ChatComposer" onRender={onRender("ChatComposer")}>
            <ChatComposer isOpen={true} />
          </Profiler>
          <Profiler
            id="SpaceQuickActions"
            onRender={onRender("SpaceQuickActions")}
          >
            <SpaceQuickActions actions={quickActions} />
          </Profiler>
          <Profiler id="EditorStatusBar" onRender={onRender("EditorStatusBar")}>
            <EditorStatusBar />
          </Profiler>
          <Profiler id="OutlinePanel" onRender={onRender("OutlinePanel")}>
            <OutlinePanel />
          </Profiler>
        </TooltipProvider>,
      );

      // Verify initial mount rendered OutlinePanel with Intro
      expect(screen.getAllByText("Intro").length).toBeGreaterThan(0);

      // Flush any async mount effects before resetting render counters
      await act(async () => {
        await Promise.resolve();
      });

      // Reset all render counts after initial mount settles
      for (const key of Object.keys(renderCounts)) {
        renderCounts[key] = 0;
      }

      // Burst of typing + cursor moves (including clean -> dirty transition and adding a new section)
      act(() => {
        const doc = useDocumentStore.getState();
        for (let i = 1; i <= 15; i++) {
          doc.updateFileContent(
            "main.tex",
            `\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nHello world ${i}\n\\section{Results}\n\\end{document}\n`,
          );
          doc.setCursorPosition(24 + i);
        }
      });

      // All non-content workspace components must have ZERO re-renders
      expect(renderCounts.Sidebar).toBe(0);
      expect(renderCounts.LatexEditor).toBe(0);
      expect(renderCounts.PdfPreview).toBe(0);
      expect(renderCounts.PdfViewer).toBe(0);
      expect(renderCounts.ChatComposer).toBe(0);
      expect(renderCounts.SpaceQuickActions).toBe(0);

      // Targeted subscribers MUST have updated
      expect(renderCounts.EditorStatusBar).toBeGreaterThan(0);
      expect(renderCounts.OutlinePanel).toBeGreaterThan(0);
      expect(screen.getAllByText("Results").length).toBeGreaterThan(0);
    });
  });

  describe("store and registry lifecycle synchronization", () => {
    it("openProject clears previous buffers and loads fresh buffers cleanly", async () => {
      documentBufferRegistry.loadBuffer("stale.tex", "stale content", {
        isDirty: true,
      });
      documentBufferRegistry.setCursorPosition(42);

      vi.mocked(scanProjectFolder).mockResolvedValueOnce({
        files: [
          {
            relativePath: "paper.tex",
            absolutePath: "/new-proj/paper.tex",
            type: "tex",
            fileSize: 64,
          },
        ],
        folders: [],
      });
      vi.mocked(readTexFileContent).mockResolvedValueOnce(
        "\\documentclass{article}\n\\begin{document}Fresh\\end{document}",
      );

      await useDocumentStore.getState().openProject("/new-proj");

      expect(documentBufferRegistry.hasContent("stale.tex")).toBe(false);
      expect(documentBufferRegistry.isDirty("stale.tex")).toBe(false);
      expect(documentBufferRegistry.getCursorPosition()).toBe(0);
      expect(documentBufferRegistry.getContent("paper.tex")).toBe(
        "\\documentclass{article}\n\\begin{document}Fresh\\end{document}",
      );
      expect(documentBufferRegistry.isDirty("paper.tex")).toBe(false);
    });

    it("renameFile moves buffer content, dirty flag, and lastEditedFileId to the new key", async () => {
      const mainFile = makeProjectFile({
        id: "old.tex",
        relativePath: "old.tex",
      });
      seedProject([{ file: mainFile, content: "original" }]);

      useDocumentStore.getState().updateFileContent("old.tex", "edited");
      expect(documentBufferRegistry.isDirty("old.tex")).toBe(true);
      expect(documentBufferRegistry.getLastEditedFileId()).toBe("old.tex");

      await useDocumentStore.getState().renameFile("old.tex", "new.tex");

      expect(documentBufferRegistry.hasContent("old.tex")).toBe(false);
      expect(documentBufferRegistry.isDirty("old.tex")).toBe(false);
      expect(documentBufferRegistry.getContent("new.tex")).toBe("edited");
      expect(documentBufferRegistry.isDirty("new.tex")).toBe(true);
      expect(documentBufferRegistry.getLastEditedFileId()).toBe("new.tex");
      expect(useDocumentStore.getState().activeFileId).toBe("new.tex");
    });

    it("deleteFile removes buffer content and dirty flag from registry", async () => {
      const a = makeProjectFile({ id: "a.tex", relativePath: "a.tex" });
      const b = makeProjectFile({ id: "b.tex", relativePath: "b.tex" });
      seedProject([
        { file: a, content: "content A" },
        { file: b, content: "content B" },
      ]);

      useDocumentStore.getState().updateFileContent("a.tex", "dirty A");

      await useDocumentStore.getState().deleteFile("a.tex");

      expect(documentBufferRegistry.hasContent("a.tex")).toBe(false);
      expect(documentBufferRegistry.isDirty("a.tex")).toBe(false);
      expect(documentBufferRegistry.getLastEditedFileId()).toBeNull();
      expect(documentBufferRegistry.getContent("b.tex")).toBe("content B");
    });

    it("saveAllFiles writes all dirty buffers and clears dirty flags", async () => {
      const a = makeProjectFile({ id: "a.tex", relativePath: "a.tex" });
      const b = makeProjectFile({ id: "b.tex", relativePath: "b.tex" });
      seedProject([
        { file: a, content: "A0" },
        { file: b, content: "B0" },
      ]);

      useDocumentStore.getState().updateFileContent("a.tex", "A1");
      useDocumentStore.getState().updateFileContent("b.tex", "B1");

      await useDocumentStore.getState().saveAllFiles();

      expect(writeTexFileContent).toHaveBeenCalledWith("/proj/a.tex", "A1");
      expect(writeTexFileContent).toHaveBeenCalledWith("/proj/b.tex", "B1");
      expect(documentBufferRegistry.isDirty("a.tex")).toBe(false);
      expect(documentBufferRegistry.isDirty("b.tex")).toBe(false);
      expect(documentBufferRegistry.hasAnyDirty()).toBe(false);
    });

    it("reloadFile updates buffer from disk and clears dirty flag", async () => {
      const mainFile = makeProjectFile({ id: "main.tex" });
      seedProject([{ file: mainFile, content: "local edit", isDirty: true }]);

      vi.mocked(readTexFileContent).mockResolvedValueOnce("from disk");
      await useDocumentStore.getState().reloadFile("main.tex");

      expect(documentBufferRegistry.getContent("main.tex")).toBe("from disk");
      expect(documentBufferRegistry.isDirty("main.tex")).toBe(false);
    });

    it("applyFsChanges synchronizes modified and deleted files with documentBufferRegistry", async () => {
      const a = makeProjectFile({ id: "a.tex", relativePath: "a.tex" });
      const b = makeProjectFile({ id: "b.tex", relativePath: "b.tex" });
      seedProject([
        { file: a, content: "A0" },
        { file: b, content: "B0" },
      ]);

      vi.mocked(readTexFileContent).mockResolvedValueOnce("A-from-disk");

      await useDocumentStore.getState().applyFsChanges({
        rootPath: "/proj",
        created: [],
        changed: ["a.tex"],
        deleted: ["b.tex"],
        rescanFolders: false,
      });

      expect(documentBufferRegistry.getContent("a.tex")).toBe("A-from-disk");
      expect(documentBufferRegistry.isDirty("a.tex")).toBe(false);
      expect(documentBufferRegistry.hasContent("b.tex")).toBe(false);
      expect(useDocumentStore.getState().files.map((f) => f.id)).toEqual([
        "a.tex",
      ]);
    });
  });
});
