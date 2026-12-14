import { describe, it, expect, beforeEach, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { readTextFile, remove, rename } from "@tauri-apps/plugin-fs";
import {
  useDocumentStore,
  registerEditorContentFlush,
  getCurrentPdfBytes,
  getCurrentPdfRootId,
  clearPdfBytesCache,
  type ProjectFile,
  type ProjectFsChangeEvent,
} from "@/stores/document-store";
import { createAutoCompileScheduler } from "@/lib/auto-compile";
import { setCompileRootPreference } from "@/lib/compile-root-preference";
import { LARGE_FILE_THRESHOLD, computeSha256Hex } from "@/lib/tauri/fs";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { useProjectStore } from "@/stores/project-store";

// Mock history store
const { loadSnapshotsMock, stopStreamingTabMock } = vi.hoisted(() => ({
  loadSnapshotsMock: vi.fn((_rootPath: string) => Promise.resolve()),
  stopStreamingTabMock: vi.fn((_tabId: string) => Promise.resolve()),
}));

vi.mock("@/stores/history-store", () => ({
  useHistoryStore: {
    getState: vi.fn(() => ({
      init: vi.fn(() => Promise.resolve()),
      loadSnapshots: loadSnapshotsMock,
      createSnapshot: vi.fn(() => Promise.resolve()),
      reset: vi.fn(),
    })),
  },
}));

// Mock claude-chat-store
vi.mock("@/stores/claude-chat-store", () => ({
  useClaudeChatStore: {
    getState: vi.fn(() => ({
      newSession: vi.fn(),
    })),
  },
  stopStreamingTab: (tabId: string) => stopStreamingTabMock(tabId),
}));

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "main.tex",
    name: "main.tex",
    relativePath: "main.tex",
    absolutePath: "/project/main.tex",
    type: "tex",
    content: "Hello World",
    isDirty: false,
    ...overrides,
  };
}

describe("useDocumentStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    useDocumentStore.setState({
      projectRoot: "/project",
      files: [makeFile()],
      folders: [],
      activeFileId: "main.tex",
      cursorPosition: 5, // after "Hello"
      selectionRange: null,
      jumpToPosition: null,
      isThreadOpen: false,
      pdfRevision: 0,
      compileError: null,
      isCompiling: false,
      pendingRecompile: false,
      isSaving: false,
      initialized: true,
      isWatcherActive: false,
      contentGeneration: 0,
    });
    useProjectStore.setState({
      recentProjects: [],
      lastProjectFolder: null,
    });
  });

  describe("getActiveFile logic", () => {
    it("insertAtCursor finds the correct active file", () => {
      // Validates that getActiveFile() correctly resolves the active file
      // by confirming insertAtCursor modifies the right file's content
      useDocumentStore.getState().insertAtCursor("!");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello! World");
    });

    it("returns null for nonexistent activeFileId (no-op on insert)", () => {
      useDocumentStore.setState({ activeFileId: "nonexistent" });
      useDocumentStore.getState().insertAtCursor("text");
      // Files should not be modified
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello World");
    });
  });

  describe("openProject", () => {
    /** Canned scan result served by the mocked `scan_project_folder` command. */
    function mockScan(
      files: Array<{
        relativePath: string;
        absolutePath: string;
        type: string;
        fileSize?: number;
      }>,
      folders: string[] = [],
    ) {
      return { files, folders };
    }

    it("re-authorizes the project directory before scanning", async () => {
      const projectPath = "E:\\overleaf-cache\\论文项目";
      let resolveAuthorization!: () => void;
      const authorizationPromise = new Promise<void>((resolve) => {
        resolveAuthorization = resolve;
      });
      const scannedPaths: string[] = [];

      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "allow_project_directory") {
          await authorizationPromise;
          return undefined;
        }
        if (cmd === "scan_project_folder") {
          scannedPaths.push(args?.rootPath);
          return mockScan([
            {
              relativePath: "main.tex",
              absolutePath: `${projectPath}/main.tex`,
              type: "tex",
            },
          ]);
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");

      const openProjectPromise = useDocumentStore
        .getState()
        .openProject(projectPath);

      expect(invoke).toHaveBeenCalledWith("allow_project_directory", {
        rootPath: projectPath,
      });
      // The scan must not start until the directory is authorized.
      expect(scannedPaths).toEqual([]);

      resolveAuthorization();
      await openProjectPromise;

      expect(scannedPaths).toEqual([projectPath]);
      expect(
        useDocumentStore.getState().files.map((f) => f.relativePath),
      ).toEqual(["main.tex"]);
    });

    it("loads text content concurrently for all scanned text files", async () => {
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return mockScan([
            {
              relativePath: "main.tex",
              absolutePath: "/project/main.tex",
              type: "tex",
            },
            {
              relativePath: "chapters/intro.tex",
              absolutePath: "/project/chapters/intro.tex",
              type: "tex",
            },
            {
              relativePath: "refs.bib",
              absolutePath: "/project/refs.bib",
              type: "bib",
            },
            {
              relativePath: "figure.png",
              absolutePath: "/project/figure.png",
              type: "image",
              fileSize: 2048,
            },
          ]);
        }
        return undefined as never;
      });
      const readPaths: string[] = [];
      vi.mocked(readTextFile).mockImplementation(async (path) => {
        readPaths.push(String(path));
        return `content of ${String(path)}`;
      });

      await useDocumentStore.getState().openProject("/project");

      // Text files are loaded; images are not embedded as dataUrls at open.
      const state = useDocumentStore.getState();
      expect(readPaths.sort()).toEqual([
        "/project/chapters/intro.tex",
        "/project/main.tex",
        "/project/refs.bib",
      ]);
      expect(state.files.find((f) => f.id === "main.tex")?.content).toBe(
        "content of /project/main.tex",
      );
      const image = state.files.find((f) => f.type === "image");
      expect(image?.dataUrl).toBeUndefined();
    });
  });

  describe("renameProject", () => {
    function mockScanCommand() {
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "main.tex",
                absolutePath: "/work/renamed/main.tex",
                type: "tex",
                fileSize: 0,
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });
    }

    it("renames the project folder and reopens the new path", async () => {
      mockScanCommand();
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");
      useProjectStore.setState({
        recentProjects: [{ path: "/work/old", name: "old", lastOpened: 1 }],
        lastProjectFolder: "/work",
      });
      useDocumentStore.setState({
        projectRoot: "/work/old",
        files: [makeFile({ absolutePath: "/work/old/main.tex" })],
      });

      await useDocumentStore.getState().renameProject("renamed");

      expect(rename).toHaveBeenCalledWith("/work/old", "/work/renamed");
      expect(invoke).toHaveBeenCalledWith("migrate_project_sessions", {
        oldProjectPath: "/work/old",
        newProjectPath: "/work/renamed",
      });
      expect(invoke).toHaveBeenCalledWith("allow_project_directory", {
        rootPath: "/work/renamed",
      });
      expect(useDocumentStore.getState().projectRoot).toBe("/work/renamed");
      expect(useProjectStore.getState().recentProjects[0]).toMatchObject({
        path: "/work/renamed",
        name: "renamed",
      });
      expect(
        useProjectStore
          .getState()
          .recentProjects.some((project) => project.path === "/work/old"),
      ).toBe(false);
      expect(useProjectStore.getState().lastProjectFolder).toBe("/work");
    });

    it("saves dirty files before renaming the project folder", async () => {
      mockScanCommand();
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");
      useDocumentStore.setState({
        projectRoot: "/work/old",
        files: [
          makeFile({
            absolutePath: "/work/old/main.tex",
            content: "dirty",
            isDirty: true,
          }),
        ],
      });

      await useDocumentStore.getState().renameProject("renamed");

      expect(invoke).toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.objectContaining({
          path: "/work/old/main.tex",
          content: "dirty",
          force: false,
        }),
      );
      expect(rename).toHaveBeenCalledWith("/work/old", "/work/renamed");
    });

    it("stops a streaming chat once before renaming", async () => {
      mockScanCommand();
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");
      vi.mocked(useClaudeChatStore.getState).mockReturnValue({
        newSession: vi.fn(),
        tabs: [{ id: "tab-live", isStreaming: true }],
      } as never);
      useDocumentStore.setState({
        projectRoot: "/work/old",
        files: [makeFile({ absolutePath: "/work/old/main.tex" })],
      });

      await useDocumentStore.getState().renameProject("renamed");

      expect(stopStreamingTabMock).toHaveBeenCalledTimes(1);
      expect(stopStreamingTabMock).toHaveBeenCalledWith("tab-live");
      expect(invoke).not.toHaveBeenCalledWith(
        "cancel_claude_execution",
        expect.anything(),
      );
      expect(invoke).not.toHaveBeenCalledWith(
        "stop_native_agent",
        expect.anything(),
      );
    });
  });

  describe("insertAtCursor", () => {
    it("inserts text at cursor position", () => {
      useDocumentStore.getState().insertAtCursor(", Beautiful");
      const state = useDocumentStore.getState();
      const file = state.files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello, Beautiful World");
      expect(file.isDirty).toBe(true);
    });

    it("updates cursor position after insert", () => {
      useDocumentStore.getState().insertAtCursor("!");
      expect(useDocumentStore.getState().cursorPosition).toBe(6);
    });

    it("inserts at beginning when cursor is at 0", () => {
      useDocumentStore.setState({ cursorPosition: 0 });
      useDocumentStore.getState().insertAtCursor(">> ");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe(">> Hello World");
    });

    it("inserts at end when cursor is at content length", () => {
      useDocumentStore.setState({ cursorPosition: 11 }); // "Hello World".length
      useDocumentStore.getState().insertAtCursor("!");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello World!");
    });

    it("does nothing for image files", () => {
      useDocumentStore.setState({
        files: [makeFile({ type: "image", content: undefined })],
      });
      useDocumentStore.getState().insertAtCursor("text");
      const file = useDocumentStore.getState().files[0];
      expect(file.content).toBeUndefined();
    });

    it("handles empty content", () => {
      useDocumentStore.setState({
        files: [makeFile({ content: "" })],
        cursorPosition: 0,
      });
      useDocumentStore.getState().insertAtCursor("New text");
      const file = useDocumentStore.getState().files[0];
      expect(file.content).toBe("New text");
    });
  });

  describe("replaceSelection", () => {
    it("replaces a range of text", () => {
      // Replace "World" (indices 6-11) with "Universe"
      useDocumentStore.getState().replaceSelection(6, 11, "Universe");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello Universe");
      expect(file.isDirty).toBe(true);
    });

    it("updates cursor position to end of replacement", () => {
      useDocumentStore.getState().replaceSelection(6, 11, "Universe");
      expect(useDocumentStore.getState().cursorPosition).toBe(14); // 6 + "Universe".length
    });

    it("can delete text (empty replacement)", () => {
      useDocumentStore.getState().replaceSelection(5, 11, "");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello");
    });

    it("can insert at a point (start === end)", () => {
      useDocumentStore.getState().replaceSelection(5, 5, " Beautiful");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello Beautiful World");
    });

    it("does nothing for pdf files", () => {
      useDocumentStore.setState({
        files: [makeFile({ type: "pdf", content: "pdf-data" })],
      });
      useDocumentStore.getState().replaceSelection(0, 3, "new");
      expect(useDocumentStore.getState().files[0].content).toBe("pdf-data");
    });
  });

  describe("findAndReplace", () => {
    it("replaces first occurrence", () => {
      const result = useDocumentStore
        .getState()
        .findAndReplace("World", "Universe");
      expect(result).toBe(true);
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("Hello Universe");
      expect(file.isDirty).toBe(true);
    });

    it("returns false when find string is not found", () => {
      const result = useDocumentStore.getState().findAndReplace("xyz", "abc");
      expect(result).toBe(false);
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.isDirty).toBe(false); // not modified
    });

    it("replaces only first occurrence (String.replace behavior)", () => {
      useDocumentStore.setState({
        files: [makeFile({ content: "aaa bbb aaa" })],
      });
      useDocumentStore.getState().findAndReplace("aaa", "ccc");
      const file = useDocumentStore.getState().files[0];
      expect(file.content).toBe("ccc bbb aaa");
    });

    it("handles special regex characters in find string", () => {
      useDocumentStore.setState({
        files: [makeFile({ content: "price is $10.00" })],
      });
      const result = useDocumentStore
        .getState()
        .findAndReplace("$10.00", "€12.00");
      expect(result).toBe(true);
      expect(useDocumentStore.getState().files[0].content).toBe(
        "price is €12.00",
      );
    });

    it("does nothing for image files", () => {
      useDocumentStore.setState({
        files: [makeFile({ type: "image" })],
      });
      const result = useDocumentStore.getState().findAndReplace("Hello", "Bye");
      expect(result).toBe(false);
    });
  });

  describe("updateFileContent", () => {
    it("updates content and marks dirty", () => {
      useDocumentStore.getState().updateFileContent("main.tex", "New content");
      const file = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(file.content).toBe("New content");
      expect(file.isDirty).toBe(true);
    });

    it("does not affect other files", () => {
      useDocumentStore.setState({
        files: [
          makeFile(),
          makeFile({
            id: "other.tex",
            name: "other.tex",
            relativePath: "other.tex",
            content: "Other",
          }),
        ],
      });
      useDocumentStore.getState().updateFileContent("main.tex", "Changed");
      const other = useDocumentStore
        .getState()
        .files.find((f) => f.id === "other.tex")!;
      expect(other.content).toBe("Other");
      expect(other.isDirty).toBe(false);
    });

    it("flushes pending editor edits before writing", () => {
      // Simulate un-flushed keystrokes held by the editor's debounce.
      const flush = vi.fn(() => {
        useDocumentStore.setState((s) => ({
          files: s.files.map((f) =>
            f.id === "main.tex" ? { ...f, content: "Hello Typed" } : f,
          ),
        }));
      });
      registerEditorContentFlush(flush);
      try {
        useDocumentStore.getState().updateFileContent("main.tex", "Replaced");
        expect(flush).toHaveBeenCalledTimes(1);
        // The external write wins, but it observed the flushed base.
        expect(
          useDocumentStore.getState().files.find((f) => f.id === "main.tex")
            ?.content,
        ).toBe("Replaced");
      } finally {
        registerEditorContentFlush(null);
      }
    });
  });

  describe("editor flush seam for store-side mutations", () => {
    it("insertAtCursor flushes pending editor edits first", () => {
      useDocumentStore.setState({ cursorPosition: 5 }); // after "Hello"
      const flush = vi.fn(() => {
        useDocumentStore.setState((s) => ({
          files: s.files.map((f) =>
            f.id === "main.tex" ? { ...f, content: "Hello Typed World" } : f,
          ),
          cursorPosition: 11,
        }));
      });
      registerEditorContentFlush(flush);
      try {
        useDocumentStore.getState().insertAtCursor(" [x]");
        const file = useDocumentStore
          .getState()
          .files.find((f) => f.id === "main.tex")!;
        // Insertion applied against the flushed content, not the stale base.
        expect(file.content).toBe("Hello Typed [x] World");
      } finally {
        registerEditorContentFlush(null);
      }
    });

    it("findAndReplace works when no editor flush is registered", () => {
      const result = useDocumentStore.getState().findAndReplace("World", "Bye");
      expect(result).toBe(true);
      expect(
        useDocumentStore.getState().files.find((f) => f.id === "main.tex")
          ?.content,
      ).toBe("Hello Bye");
    });
  });

  describe("addFile", () => {
    it("adds a new file and sets it active", () => {
      const id = useDocumentStore.getState().addFile({
        name: "refs.bib",
        relativePath: "refs.bib",
        absolutePath: "/project/refs.bib",
        type: "bib",
        content: "@article{...}",
      });
      expect(id).toBe("refs.bib");
      const state = useDocumentStore.getState();
      expect(state.files).toHaveLength(2);
      expect(state.activeFileId).toBe("refs.bib");
    });
  });

  describe("setActiveFile", () => {
    it("changes active file and resets selection", () => {
      useDocumentStore.setState({
        files: [
          makeFile(),
          makeFile({ id: "ch1.tex", name: "ch1.tex", relativePath: "ch1.tex" }),
        ],
        cursorPosition: 100,
        selectionRange: { start: 10, end: 20 },
      });
      useDocumentStore.getState().setActiveFile("ch1.tex");
      const state = useDocumentStore.getState();
      expect(state.activeFileId).toBe("ch1.tex");
      // cursorPosition is preserved — the editor restores it from per-file cache
      expect(state.cursorPosition).toBe(100);
      expect(state.selectionRange).toBeNull();
    });

    it("keeps the current PDF when switching to a non-tex file", () => {
      const pdfBytes = new Uint8Array([1, 2, 3]);
      useDocumentStore.setState({
        files: [
          makeFile({
            content:
              "\\documentclass{article}\\begin{document}Hi\\end{document}",
          }),
          makeFile({
            id: "analysis.py",
            name: "analysis.py",
            relativePath: "analysis.py",
            absolutePath: "/project/analysis.py",
            type: "other",
            content: "print('hello')",
          }),
        ],
        activeFileId: "main.tex",
        selectionRange: { start: 0, end: 3 },
      });
      useDocumentStore.getState().setPdfData(pdfBytes, "main.tex");
      const revisionBefore = useDocumentStore.getState().pdfRevision;

      useDocumentStore.getState().setActiveFile("analysis.py");

      const state = useDocumentStore.getState();
      expect(state.activeFileId).toBe("analysis.py");
      expect(state.selectionRange).toBeNull();
      expect(state.pdfRevision).toBe(revisionBefore);
      expect(getCurrentPdfRootId()).toBe("main.tex");
      expect(getCurrentPdfBytes()).toEqual(pdfBytes);
    });

    it("keeps the pinned preview target when switching editor .tex files", () => {
      const mainPdf = new Uint8Array([1, 2, 3]);
      const coverPdf = new Uint8Array([4, 5, 6]);
      useDocumentStore.setState({
        projectRoot: "/project",
        files: [
          makeFile({
            content:
              "\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}",
          }),
          makeFile({
            id: "ch1.tex",
            name: "ch1.tex",
            relativePath: "ch1.tex",
            content: "% !TEX root = main.tex\n\\section{One}",
          }),
          makeFile({
            id: "cover.tex",
            name: "cover.tex",
            relativePath: "cover.tex",
            absolutePath: "/project/cover.tex",
            content:
              "\\documentclass{letter}\\begin{document}Hi\\end{document}",
          }),
        ],
        activeFileId: "main.tex",
      });
      useDocumentStore.getState().setPdfData(mainPdf, "main.tex");
      useDocumentStore.getState().setPdfData(coverPdf, "cover.tex");
      setCompileRootPreference("/project", "cover.tex");
      useDocumentStore.getState().setPreviewRoot("cover.tex");

      useDocumentStore.getState().setActiveFile("ch1.tex");

      expect(useDocumentStore.getState().activeFileId).toBe("ch1.tex");
      expect(getCurrentPdfRootId()).toBe("cover.tex");
      expect(getCurrentPdfBytes()).toEqual(coverPdf);
    });
  });

  describe("saveFile", () => {
    beforeEach(() => {
      vi.mocked(invoke).mockReset();
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "write_file_if_unmodified") {
          return { mtime_ms: 1234, sha256: "saved-sha" };
        }
        return undefined;
      });
    });

    it("saves a dirty file with content to disk via write_file_if_unmodified", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: true, content: "saved content" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(invoke).toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.objectContaining({
          path: "/project/main.tex",
          content: "saved content",
          force: false,
        }),
      );
      expect(useDocumentStore.getState().files[0].isDirty).toBe(false);
    });

    it("saves a dirty file with empty string content (regression: empty content is not falsy-skipped)", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: true, content: "" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(invoke).toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.objectContaining({
          path: "/project/main.tex",
          content: "",
          force: false,
        }),
      );
      expect(useDocumentStore.getState().files[0].isDirty).toBe(false);
    });

    it("skips saving when content is null", async () => {
      useDocumentStore.setState({
        files: [
          makeFile({ isDirty: true, content: null as unknown as string }),
        ],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(invoke).not.toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.anything(),
      );
    });

    it("skips saving when file is not dirty", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: false, content: "clean" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(invoke).not.toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.anything(),
      );
    });
  });

  describe("saveAllFiles", () => {
    beforeEach(() => {
      vi.mocked(invoke).mockReset();
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "write_file_if_unmodified") {
          return { mtime_ms: 1234, sha256: "saved-sha" };
        }
        return undefined;
      });
    });

    it("saves all dirty files", async () => {
      useDocumentStore.setState({
        files: [
          makeFile({ isDirty: true, content: "dirty content" }),
          makeFile({
            id: "clean.tex",
            name: "clean.tex",
            absolutePath: "/project/clean.tex",
            relativePath: "clean.tex",
            isDirty: false,
            content: "clean",
          }),
        ],
      });
      await useDocumentStore.getState().saveAllFiles();
      const writeCalls = vi
        .mocked(invoke)
        .mock.calls.filter(([cmd]) => cmd === "write_file_if_unmodified");
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0]?.[1]).toMatchObject({
        path: "/project/main.tex",
        content: "dirty content",
        force: false,
      });
    });

    it("saves dirty files with empty string content (regression: empty string is not falsy-skipped)", async () => {
      useDocumentStore.setState({
        files: [
          makeFile({ isDirty: true, content: "" }),
          makeFile({
            id: "slide.tex",
            name: "slide.tex",
            absolutePath: "/project/slide.tex",
            relativePath: "slide.tex",
            isDirty: true,
            content: "",
          }),
        ],
      });
      await useDocumentStore.getState().saveAllFiles();
      const writeCalls = vi
        .mocked(invoke)
        .mock.calls.filter(([cmd]) => cmd === "write_file_if_unmodified");
      expect(writeCalls).toHaveLength(2);
      expect(writeCalls[0]?.[1]).toMatchObject({
        path: "/project/main.tex",
        content: "",
      });
      expect(writeCalls[1]?.[1]).toMatchObject({
        path: "/project/slide.tex",
        content: "",
      });
      // Both should be marked clean
      const files = useDocumentStore.getState().files;
      expect(files.every((f) => !f.isDirty)).toBe(true);
    });

    it("skips files with null content even if dirty", async () => {
      useDocumentStore.setState({
        files: [
          makeFile({ isDirty: true, content: null as unknown as string }),
        ],
      });
      await useDocumentStore.getState().saveAllFiles();
      expect(invoke).not.toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.anything(),
      );
    });
  });

  describe("save dirty-clear race", () => {
    beforeEach(() => {
      vi.mocked(invoke).mockReset();
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "write_file_if_unmodified") {
          return { mtime_ms: 1234, sha256: "saved-sha" };
        }
        return undefined;
      });
    });

    function editDuringPendingSave(id: string, content: string) {
      useDocumentStore.setState((s) => ({
        files: s.files.map((f) =>
          f.id === id ? { ...f, content, isDirty: true } : f,
        ),
      }));
    }

    it("saveFile keeps the file dirty when its content changes while the write is in flight", async () => {
      let resolveWrite!: () => void;
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "write_file_if_unmodified") {
          await new Promise<void>((resolve) => {
            resolveWrite = resolve;
          });
          return { mtime_ms: 1234, sha256: "saved-sha" };
        }
        return undefined;
      });
      useDocumentStore.setState({
        files: [makeFile({ isDirty: true, content: "v1" })],
      });

      const savePromise = useDocumentStore.getState().saveFile("main.tex");
      editDuringPendingSave("main.tex", "v2");
      resolveWrite();
      await savePromise;

      const file = useDocumentStore.getState().files[0];
      expect(file.content).toBe("v2");
      expect(file.isDirty).toBe(true);
    });

    it("saveFile clears dirty state when content did not change during the write", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: true, content: "v1" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(useDocumentStore.getState().files[0].isDirty).toBe(false);
    });

    it("saveAllFiles only clears files whose content did not change during the writes", async () => {
      let releaseStale!: () => void;
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      vi.mocked(invoke).mockImplementation(
        async (cmd: string, args?: unknown) => {
          if (cmd === "write_file_if_unmodified") {
            if (
              (args as Record<string, unknown> | undefined)?.path ===
              "/project/main.tex"
            ) {
              await staleGate;
            }
            return { mtime_ms: 1234, sha256: "saved-sha" };
          }
          return undefined;
        },
      );
      useDocumentStore.setState({
        files: [
          makeFile({ isDirty: true, content: "editing..." }),
          makeFile({
            id: "slide.tex",
            name: "slide.tex",
            absolutePath: "/project/slide.tex",
            relativePath: "slide.tex",
            isDirty: true,
            content: "slide",
          }),
        ],
      });

      const savePromise = useDocumentStore.getState().saveAllFiles();
      editDuringPendingSave("main.tex", "edited more");
      releaseStale();
      await savePromise;

      expect(invoke).toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.objectContaining({
          path: "/project/main.tex",
          content: "editing...",
        }),
      );
      const files = useDocumentStore.getState().files;
      expect(files.find((f) => f.id === "main.tex")?.isDirty).toBe(true);
      expect(files.find((f) => f.id === "main.tex")?.content).toBe(
        "edited more",
      );
      expect(files.find((f) => f.id === "slide.tex")?.isDirty).toBe(false);
    });
  });

  describe("openProject concurrency", () => {
    it("the last initiated open wins and the loser writes no state", async () => {
      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "allow_project_directory") return undefined;
        if (cmd === "scan_project_folder") {
          if (args?.rootPath === "/proj-a") {
            await gateA;
            return {
              files: [
                {
                  relativePath: "a-main.tex",
                  absolutePath: "/proj-a/a-main.tex",
                  type: "tex",
                },
              ],
              folders: [],
            };
          }
          return {
            files: [
              {
                relativePath: "b-main.tex",
                absolutePath: "/proj-b/b-main.tex",
                type: "tex",
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");

      const openA = useDocumentStore.getState().openProject("/proj-a");
      const openB = useDocumentStore.getState().openProject("/proj-b");
      await openB;
      releaseA();
      await openA;
      // Let any fire-and-forget continuations of the loser settle.
      await vi.waitFor(() => {
        expect(loadSnapshotsMock).toHaveBeenCalledWith("/proj-b");
      });

      const state = useDocumentStore.getState();
      expect(state.projectRoot).toBe("/proj-b");
      expect(state.files.map((f) => f.relativePath)).toEqual(["b-main.tex"]);
      expect(state.initialized).toBe(true);

      const snapshotRoots = loadSnapshotsMock.mock.calls
        .map((call) => call[0])
        .filter((root: unknown) => root === "/proj-a");
      expect(snapshotRoots).toEqual([]);
    });
  });

  describe("deleteFile / deleteFolder disk-failure propagation", () => {
    it("deleteFile rejects and keeps the store entry when the disk delete fails", async () => {
      useDocumentStore.setState({
        files: [
          makeFile(),
          makeFile({
            id: "ch1.tex",
            name: "ch1.tex",
            relativePath: "ch1.tex",
            absolutePath: "/project/ch1.tex",
          }),
        ],
        activeFileId: "ch1.tex",
      });
      vi.mocked(remove).mockRejectedValueOnce(new Error("os error 16"));

      await expect(
        useDocumentStore.getState().deleteFile("ch1.tex"),
      ).rejects.toThrow("os error 16");

      const state = useDocumentStore.getState();
      expect(state.files.map((f) => f.id)).toContain("ch1.tex");
      expect(state.activeFileId).toBe("ch1.tex");
    });

    it("deleteFile removes the entry when the disk delete succeeds", async () => {
      useDocumentStore.setState({
        files: [
          makeFile(),
          makeFile({
            id: "ch1.tex",
            name: "ch1.tex",
            relativePath: "ch1.tex",
            absolutePath: "/project/ch1.tex",
          }),
        ],
        activeFileId: "ch1.tex",
      });
      vi.mocked(remove).mockResolvedValue(undefined as never);

      await useDocumentStore.getState().deleteFile("ch1.tex");

      expect(useDocumentStore.getState().files.map((f) => f.id)).toEqual([
        "main.tex",
      ]);
      expect(useDocumentStore.getState().activeFileId).toBe("main.tex");
    });

    it("deleteFolder rejects and keeps entries when the recursive delete fails", async () => {
      useDocumentStore.setState({
        files: [
          makeFile(),
          makeFile({
            id: "chapters/intro.tex",
            name: "intro.tex",
            relativePath: "chapters/intro.tex",
            absolutePath: "/project/chapters/intro.tex",
          }),
        ],
        folders: ["chapters"],
      });
      vi.mocked(remove).mockRejectedValueOnce(new Error("os error 66"));

      await expect(
        useDocumentStore.getState().deleteFolder("chapters"),
      ).rejects.toThrow("os error 66");

      const state = useDocumentStore.getState();
      expect(state.folders).toContain("chapters");
      expect(state.files.map((f) => f.id)).toContain("chapters/intro.tex");
    });
  });

  describe("applyFsChanges (incremental watcher sync)", () => {
    it("reloads only reported changed non-dirty files and preserves unchanged ProjectFile references", async () => {
      const mainFile = makeFile({
        id: "main.tex",
        name: "main.tex",
        relativePath: "main.tex",
        absolutePath: "/project/main.tex",
        content: "original main",
      });
      const ch1File = makeFile({
        id: "chapters/ch1.tex",
        name: "ch1.tex",
        relativePath: "chapters/ch1.tex",
        absolutePath: "/project/chapters/ch1.tex",
        content: "original ch1",
      });
      const dirtyFile = makeFile({
        id: "chapters/dirty.tex",
        name: "dirty.tex",
        relativePath: "chapters/dirty.tex",
        absolutePath: "/project/chapters/dirty.tex",
        content: "unsaved user edits",
        isDirty: true,
      });

      useDocumentStore.setState({
        projectRoot: "/project",
        files: [mainFile, ch1File, dirtyFile],
        folders: ["chapters"],
        activeFileId: "main.tex",
        contentGeneration: 10,
      });

      vi.mocked(readTextFile).mockImplementation(async (path) => {
        if (String(path) === "/project/chapters/ch1.tex") {
          return "externally edited ch1";
        }
        if (String(path) === "/project/chapters/dirty.tex") {
          return "externally edited dirty";
        }
        throw new Error(`unexpected read: ${String(path)}`);
      });

      await useDocumentStore.getState().applyFsChanges({
        rootPath: "/project",
        changed: ["chapters/ch1.tex", "chapters/dirty.tex"],
        created: [],
        deleted: [],
        rescanFolders: false,
      });

      // Both changed files are read; dirty file is flagged as conflicted rather than overwritten.
      expect(readTextFile).toHaveBeenCalledTimes(2);
      expect(readTextFile).toHaveBeenCalledWith("/project/chapters/ch1.tex");
      expect(readTextFile).toHaveBeenCalledWith("/project/chapters/dirty.tex");

      const state = useDocumentStore.getState();
      expect(state.contentGeneration).toBe(11);
      // Unchanged file keeps exact object identity (zero unnecessary subscriber churn).
      expect(state.files[0]).toBe(mainFile);
      // Dirty file preserves unsaved edits and flags the external disk conflict.
      expect(state.files[2].content).toBe("unsaved user edits");
      expect(state.files[2].conflict?.diskContent).toBe(
        "externally edited dirty",
      );
      expect(state.conflictModalOpen).toBe(true);
      // Changed clean file has new content.
      expect(state.files[1]).not.toBe(ch1File);
      expect(state.files[1].content).toBe("externally edited ch1");
    });

    it("does not bump contentGeneration or replace files when disk content is identical", async () => {
      const mainFile = makeFile({ content: "same content" });
      const initialFiles = [mainFile];
      useDocumentStore.setState({
        projectRoot: "/project",
        files: initialFiles,
        contentGeneration: 5,
      });
      vi.mocked(readTextFile).mockResolvedValue("same content");

      await useDocumentStore.getState().applyFsChanges({
        rootPath: "/project",
        changed: ["main.tex"],
        created: [],
        deleted: [],
        rescanFolders: false,
      });

      const state = useDocumentStore.getState();
      expect(state.contentGeneration).toBe(5);
      expect(state.files).toBe(initialFiles);
      expect(state.files[0]).toBe(mainFile);
    });

    it("handles created and deleted files without bumping contentGeneration for PDF build outputs", async () => {
      const mainFile = makeFile({ content: "main" });
      const oldFile = makeFile({
        id: "old.tex",
        name: "old.tex",
        relativePath: "old.tex",
        absolutePath: "/project/old.tex",
        content: "old",
      });
      useDocumentStore.setState({
        projectRoot: "/project",
        files: [mainFile, oldFile],
        folders: [],
        activeFileId: "old.tex",
        contentGeneration: 3,
      });

      // PDF build output created — updates file list without bumping contentGeneration.
      await useDocumentStore.getState().applyFsChanges({
        rootPath: "/project",
        changed: [],
        created: ["main.pdf"],
        deleted: [],
        rescanFolders: false,
      });
      expect(useDocumentStore.getState().contentGeneration).toBe(3);
      expect(
        useDocumentStore.getState().files.some((f) => f.id === "main.pdf"),
      ).toBe(true);

      // Source file created and old active source file deleted — bumps contentGeneration.
      vi.mocked(readTextFile).mockResolvedValue("@article{k}");
      await useDocumentStore.getState().applyFsChanges({
        rootPath: "/project",
        changed: [],
        created: ["bib/refs.bib"],
        deleted: ["old.tex"],
        rescanFolders: false,
      });

      const state = useDocumentStore.getState();
      expect(state.contentGeneration).toBe(4);
      expect(state.files.map((f) => f.id)).toEqual([
        "main.tex",
        "main.pdf",
        "bib/refs.bib",
      ]);
      expect(state.folders).toEqual(["bib"]);
      expect(state.activeFileId).toBe("main.tex");
    });

    it("ignores stale watcher events for a different projectRoot", async () => {
      useDocumentStore.setState({
        projectRoot: "/project-b",
        files: [makeFile({ absolutePath: "/project-b/main.tex" })],
        contentGeneration: 2,
      });

      await useDocumentStore.getState().applyFsChanges({
        rootPath: "/project-a",
        changed: ["main.tex"],
        created: [],
        deleted: [],
        rescanFolders: false,
      });

      expect(readTextFile).not.toHaveBeenCalled();
      expect(useDocumentStore.getState().contentGeneration).toBe(2);
    });
  });

  describe("native watcher lifecycle & idle benchmark", () => {
    it("starts watcher on openProject, stops before renameProject, and stops on closeProject", async () => {
      const callOrder: string[] = [];
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        callOrder.push(cmd);
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "main.tex",
                absolutePath: "/work/proj/main.tex",
                type: "tex",
                fileSize: 0,
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");
      vi.mocked(rename).mockImplementation(async () => {
        callOrder.push("rename_on_disk");
      });

      await useDocumentStore.getState().openProject("/work/proj");
      expect(useDocumentStore.getState().isWatcherActive).toBe(true);
      expect(invoke).toHaveBeenCalledWith("start_project_watcher", {
        rootPath: "/work/proj",
      });
      expect(listen).toHaveBeenCalledWith(
        "project-fs-changed",
        expect.any(Function),
      );

      callOrder.length = 0;
      await useDocumentStore.getState().renameProject("proj-renamed");
      const stopIdx = callOrder.indexOf("stop_project_watcher");
      const renameIdx = callOrder.indexOf("rename_on_disk");
      expect(stopIdx).toBeGreaterThanOrEqual(0);
      expect(renameIdx).toBeGreaterThan(stopIdx);

      useDocumentStore.getState().closeProject();
      expect(useDocumentStore.getState().isWatcherActive).toBe(false);
      expect(invoke).toHaveBeenCalledWith("stop_project_watcher");
    });

    it("falls back gracefully when start_project_watcher fails (e.g. inotify limit)", async () => {
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "main.tex",
                absolutePath: "/work/proj/main.tex",
                type: "tex",
                fileSize: 0,
              },
            ],
            folders: [],
          };
        }
        if (cmd === "start_project_watcher") {
          throw new Error("OS file watch limit reached (ENOSPC)");
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockResolvedValue("\\documentclass{article}");

      await useDocumentStore.getState().openProject("/work/proj");

      const state = useDocumentStore.getState();
      expect(state.initialized).toBe(true);
      expect(state.projectRoot).toBe("/work/proj");
      expect(state.isWatcherActive).toBe(false);
    });

    it("performs zero idle scans, zero IPC reads, and zero auto-compiles over a 60s idle window", async () => {
      vi.useFakeTimers();
      try {
        let watcherCallback:
          | ((event: { payload: ProjectFsChangeEvent }) => void)
          | null = null;
        vi.mocked(listen).mockImplementationOnce(async (_event, cb) => {
          watcherCallback = cb as (event: {
            payload: ProjectFsChangeEvent;
          }) => void;
          return () => {
            watcherCallback = null;
          };
        });
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
          if (cmd === "scan_project_folder") {
            return {
              files: [
                {
                  relativePath: "main.tex",
                  absolutePath: "/project/main.tex",
                  type: "tex",
                  fileSize: 10,
                },
                {
                  relativePath: "chapters/ch1.tex",
                  absolutePath: "/project/chapters/ch1.tex",
                  type: "tex",
                  fileSize: 10,
                },
              ],
              folders: ["chapters"],
            };
          }
          return undefined as never;
        });
        vi.mocked(readTextFile).mockResolvedValue("initial content");

        await useDocumentStore.getState().openProject("/project");
        expect(useDocumentStore.getState().isWatcherActive).toBe(true);

        // Reset counters after initial openProject completes.
        let scanCalls = 0;
        let readCalls = 0;
        let compileCalls = 0;

        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
          if (cmd === "scan_project_folder") scanCalls++;
          return undefined as never;
        });
        vi.mocked(readTextFile).mockImplementation(async () => {
          readCalls++;
          return "externally updated content";
        });

        const scheduler = createAutoCompileScheduler(() => {
          compileCalls++;
        }, 120);
        const unsubscribe = useDocumentStore.subscribe((s) => {
          scheduler.sync({
            enabled: true,
            ready: s.initialized && Boolean(s.projectRoot),
            generation: s.contentGeneration,
            engine: "typst",
          });
        });
        // Establish initial baseline (same as PdfPreview mount).
        scheduler.sync({
          enabled: true,
          ready: true,
          generation: useDocumentStore.getState().contentGeneration,
          engine: "typst",
        });

        // Simulate 60 seconds of idle time on desktop (no interval polling when isWatcherActive === true).
        await vi.advanceTimersByTimeAsync(60_000);

        expect(scanCalls).toBe(0);
        expect(readCalls).toBe(0);
        expect(compileCalls).toBe(0);

        // Now simulate a single external edit reported by the Rust watcher.
        expect(watcherCallback).not.toBeNull();
        watcherCallback!({
          payload: {
            rootPath: "/project",
            changed: ["chapters/ch1.tex"],
            created: [],
            deleted: [],
            rescanFolders: false,
          },
        });
        await vi.advanceTimersByTimeAsync(200);

        expect(scanCalls).toBe(0);
        expect(readCalls).toBe(1);
        expect(compileCalls).toBe(1);

        unsubscribe();
        scheduler.dispose();
        useDocumentStore.getState().closeProject();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("refreshFiles", () => {
    it("keeps files array reference and contentGeneration unchanged when disk matches store", async () => {
      const mainFile = makeFile({
        content: "Hello World",
        fileSize: 11,
      });
      const imgFile = makeFile({
        id: "fig.png",
        name: "fig.png",
        relativePath: "fig.png",
        absolutePath: "/project/fig.png",
        type: "image",
        content: undefined,
        fileSize: 2048,
      });
      useDocumentStore.setState({
        projectRoot: "/project",
        files: [mainFile, imgFile],
        folders: ["chapters"],
        activeFileId: "main.tex",
        contentGeneration: 7,
      });

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "main.tex",
                absolutePath: "/project/main.tex",
                type: "tex",
                fileSize: 11,
              },
              {
                relativePath: "fig.png",
                absolutePath: "/project/fig.png",
                type: "image",
                fileSize: 2048,
              },
            ],
            folders: ["chapters"],
          };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockResolvedValue("Hello World");

      const filesBefore = useDocumentStore.getState().files;
      const foldersBefore = useDocumentStore.getState().folders;
      const subscriber = vi.fn();
      const unsub = useDocumentStore.subscribe(subscriber);

      await useDocumentStore.getState().refreshFiles();
      unsub();

      const after = useDocumentStore.getState();
      expect(after.files).toBe(filesBefore);
      expect(after.files[0]).toBe(mainFile);
      expect(after.files[1]).toBe(imgFile);
      expect(after.folders).toBe(foldersBefore);
      expect(after.contentGeneration).toBe(7);
      expect(subscriber).not.toHaveBeenCalled();
    });

    it("reads multiple non-dirty text files concurrently up to the concurrency-8 bound", async () => {
      const totalFiles = 20;
      const scannedFiles = Array.from({ length: totalFiles }, (_, i) => ({
        relativePath: `ch-${i}.tex`,
        absolutePath: `/project/ch-${i}.tex`,
        type: "tex" as const,
        fileSize: 10,
      }));
      useDocumentStore.setState({
        projectRoot: "/project",
        files: scannedFiles.map((f) =>
          makeFile({
            id: f.relativePath,
            name: f.relativePath,
            relativePath: f.relativePath,
            absolutePath: f.absolutePath,
            content: "old",
            fileSize: f.fileSize,
          }),
        ),
        folders: [],
        activeFileId: "ch-0.tex",
        contentGeneration: 1,
      });

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return { files: scannedFiles, folders: [] };
        }
        return undefined as never;
      });

      let inFlight = 0;
      let maxInFlight = 0;
      const pendingResolvers: Array<() => void> = [];

      vi.mocked(readTextFile).mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => {
          pendingResolvers.push(() => {
            inFlight -= 1;
            resolve();
          });
        });
        return "old";
      });

      const refreshPromise = useDocumentStore.getState().refreshFiles();

      // Wait until the first wave of workers is in flight
      await vi.waitFor(() => {
        expect(pendingResolvers.length).toBe(8);
      });
      // Must not exceed the concurrency-8 bound
      expect(inFlight).toBe(8);
      expect(maxInFlight).toBe(8);

      // Drain remaining waves until refreshFiles settles
      while (pendingResolvers.length > 0) {
        const batch = pendingResolvers.splice(0, pendingResolvers.length);
        for (const release of batch) release();
        await new Promise((r) => setTimeout(r, 0));
      }

      await refreshPromise;

      expect(readTextFile).toHaveBeenCalledTimes(totalFiles);
      expect(maxInFlight).toBe(8);
      // Contents matched store, so no commit occurred
      expect(useDocumentStore.getState().contentGeneration).toBe(1);
    });

    it("commits once and increments contentGeneration by 1 on a single text edit, file addition, file deletion, or folder change", async () => {
      const fileA = makeFile({
        id: "a.tex",
        name: "a.tex",
        relativePath: "a.tex",
        absolutePath: "/project/a.tex",
        content: "alpha",
        fileSize: 5,
      });
      const fileB = makeFile({
        id: "b.tex",
        name: "b.tex",
        relativePath: "b.tex",
        absolutePath: "/project/b.tex",
        content: "beta",
        fileSize: 4,
      });
      useDocumentStore.setState({
        projectRoot: "/project",
        files: [fileA, fileB],
        folders: ["sec"],
        activeFileId: "a.tex",
        contentGeneration: 10,
      });

      let scanFiles = [
        {
          relativePath: "a.tex",
          absolutePath: "/project/a.tex",
          type: "tex",
          fileSize: 5,
        },
        {
          relativePath: "b.tex",
          absolutePath: "/project/b.tex",
          type: "tex",
          fileSize: 4,
        },
      ];
      let scanFolders = ["sec"];
      const diskContents = new Map<string, string>([
        ["/project/a.tex", "alpha"],
        ["/project/b.tex", "beta"],
      ]);

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return { files: [...scanFiles], folders: [...scanFolders] };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockImplementation(
        async (path) => diskContents.get(String(path)) ?? "",
      );

      const subscriber = vi.fn();
      const unsub = useDocumentStore.subscribe(subscriber);

      // 1. Single text edit (same byte length to ensure content diffing, not just size)
      diskContents.set("/project/a.tex", "ALPHA");
      await useDocumentStore.getState().refreshFiles();
      expect(subscriber).toHaveBeenCalledTimes(1);
      expect(useDocumentStore.getState().contentGeneration).toBe(11);
      expect(useDocumentStore.getState().files[0]?.content).toBe("ALPHA");
      // Unchanged sibling keeps exact object reference
      expect(useDocumentStore.getState().files[1]).toBe(fileB);

      // 2. File addition
      scanFiles.push({
        relativePath: "c.tex",
        absolutePath: "/project/c.tex",
        type: "tex",
        fileSize: 5,
      });
      diskContents.set("/project/c.tex", "gamma");
      await useDocumentStore.getState().refreshFiles();
      expect(subscriber).toHaveBeenCalledTimes(2);
      expect(useDocumentStore.getState().contentGeneration).toBe(12);
      expect(useDocumentStore.getState().files.map((f) => f.id)).toEqual([
        "a.tex",
        "b.tex",
        "c.tex",
      ]);
      expect(useDocumentStore.getState().files[2]?.content).toBe("gamma");

      // 3. File deletion
      scanFiles = scanFiles.filter((f) => f.relativePath !== "c.tex");
      await useDocumentStore.getState().refreshFiles();
      expect(subscriber).toHaveBeenCalledTimes(3);
      expect(useDocumentStore.getState().contentGeneration).toBe(13);
      expect(useDocumentStore.getState().files.map((f) => f.id)).toEqual([
        "a.tex",
        "b.tex",
      ]);

      // 4. Folder change only
      scanFolders = ["sec", "appendix"];
      const filesBeforeFolderChange = useDocumentStore.getState().files;
      await useDocumentStore.getState().refreshFiles();
      expect(subscriber).toHaveBeenCalledTimes(4);
      expect(useDocumentStore.getState().contentGeneration).toBe(14);
      expect(useDocumentStore.getState().folders).toEqual(["sec", "appendix"]);
      expect(useDocumentStore.getState().files).toBe(filesBeforeFolderChange);

      unsub();
    });

    it("preserves dirty files, deleted dirty files, skipped large non-essential files, and read error fallbacks", async () => {
      const dirtyExisting = makeFile({
        id: "dirty.tex",
        name: "dirty.tex",
        relativePath: "dirty.tex",
        absolutePath: "/project/dirty.tex",
        content: "unsaved edit",
        isDirty: true,
        fileSize: 12,
      });
      const deletedDirty = makeFile({
        id: "deleted-dirty.tex",
        name: "deleted-dirty.tex",
        relativePath: "deleted-dirty.tex",
        absolutePath: "/project/deleted-dirty.tex",
        content: "local only",
        isDirty: true,
        fileSize: 10,
      });
      const largeOther = makeFile({
        id: "data.txt",
        name: "data.txt",
        relativePath: "data.txt",
        absolutePath: "/project/data.txt",
        type: "other",
        content: undefined,
        isDirty: false,
        fileSize: LARGE_FILE_THRESHOLD + 1024,
      });
      const unreadableExisting = makeFile({
        id: "locked.tex",
        name: "locked.tex",
        relativePath: "locked.tex",
        absolutePath: "/project/locked.tex",
        content: "previous content",
        isDirty: false,
        fileSize: 16,
      });

      useDocumentStore.setState({
        projectRoot: "/project",
        files: [dirtyExisting, largeOther, unreadableExisting, deletedDirty],
        folders: [],
        activeFileId: "dirty.tex",
        contentGeneration: 3,
      });

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "dirty.tex",
                absolutePath: "/project/dirty.tex",
                type: "tex",
                fileSize: 99,
              },
              {
                relativePath: "data.txt",
                absolutePath: "/project/data.txt",
                type: "other",
                fileSize: LARGE_FILE_THRESHOLD + 1024,
              },
              {
                relativePath: "locked.tex",
                absolutePath: "/project/locked.tex",
                type: "tex",
                fileSize: 16,
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });

      vi.mocked(readTextFile).mockImplementation(async (path) => {
        if (String(path) === "/project/locked.tex") {
          throw new Error("EACCES");
        }
        return "from disk";
      });

      await useDocumentStore.getState().refreshFiles();

      // Both locked.tex and dirty.tex are read (dirty.tex to detect external conflicts);
      // large data.txt is skipped.
      expect(readTextFile).toHaveBeenCalledTimes(2);
      expect(readTextFile).toHaveBeenCalledWith("/project/locked.tex");
      expect(readTextFile).toHaveBeenCalledWith("/project/dirty.tex");

      const state = useDocumentStore.getState();
      expect(state.files.map((f) => f.id)).toEqual([
        "dirty.tex",
        "data.txt",
        "locked.tex",
        "deleted-dirty.tex",
      ]);
      // Dirty file keeps unsaved content and surfaces conflict with disk version.
      expect(state.files[0].content).toBe("unsaved edit");
      expect(state.files[0].conflict?.diskContent).toBe("from disk");
      expect(state.files[1]).toBe(largeOther);
      expect(state.files[2]).toBe(unreadableExisting);
      expect(state.files[3]).toBe(deletedDirty);
      expect(state.conflictModalOpen).toBe(true);
    });

    it("ignores stale refreshFiles commit when projectRoot or openSeq changes mid-flight", async () => {
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });

      useDocumentStore.setState({
        projectRoot: "/proj-a",
        files: [
          makeFile({
            id: "a.tex",
            name: "a.tex",
            relativePath: "a.tex",
            absolutePath: "/proj-a/a.tex",
            content: "old-a",
            fileSize: 5,
          }),
        ],
        folders: [],
        activeFileId: "a.tex",
        contentGeneration: 4,
      });

      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "allow_project_directory") return undefined;
        if (cmd === "scan_project_folder") {
          if (args?.rootPath === "/proj-a") {
            return {
              files: [
                {
                  relativePath: "a.tex",
                  absolutePath: "/proj-a/a.tex",
                  type: "tex",
                  fileSize: 5,
                },
              ],
              folders: [],
            };
          }
          return {
            files: [
              {
                relativePath: "b.tex",
                absolutePath: "/proj-b/b.tex",
                type: "tex",
                fileSize: 5,
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });

      vi.mocked(readTextFile).mockImplementation(async (path) => {
        if (String(path) === "/proj-a/a.tex") {
          await readGate;
          return "stale-a";
        }
        return "fresh-b";
      });

      const staleRefresh = useDocumentStore.getState().refreshFiles();
      await vi.waitFor(() => {
        expect(readTextFile).toHaveBeenCalledWith("/proj-a/a.tex");
      });

      // Switch project while refreshFiles is awaiting IPC
      await useDocumentStore.getState().openProject("/proj-b");
      const genAfterOpen = useDocumentStore.getState().contentGeneration;
      const filesAfterOpen = useDocumentStore.getState().files;

      releaseRead();
      await staleRefresh;

      const finalState = useDocumentStore.getState();
      expect(finalState.projectRoot).toBe("/proj-b");
      expect(finalState.files).toBe(filesAfterOpen);
      expect(finalState.files.map((f) => f.relativePath)).toEqual(["b.tex"]);
      expect(finalState.contentGeneration).toBe(genAfterOpen);
    });
  });

  describe("closeProject", () => {
    it("flushes debounced editor edits so the close guard prompts instead of discarding them", async () => {
      const mainFile = makeFile({
        id: "main.tex",
        absolutePath: "/project/main.tex",
        content: "initial content",
        isDirty: false,
      });

      useDocumentStore.setState({
        projectRoot: "/project",
        files: [mainFile],
        activeFileId: "main.tex",
        initialized: true,
        pendingCloseAction: null,
      });

      // Simulate buffered CodeMirror keystrokes not yet pushed to the store
      let pendingContent: string | null = "initial content + unsaved typing";
      registerEditorContentFlush(() => {
        if (pendingContent === null) return;
        const next = pendingContent;
        pendingContent = null;
        useDocumentStore.getState().updateFileContent("main.tex", next);
      });

      try {
        await useDocumentStore.getState().closeProject();

        // The flushed keystrokes made the buffer dirty, so closing is deferred
        // to UnsavedChangesDialog and nothing is cleared or written yet.
        const state = useDocumentStore.getState();
        expect(state.pendingCloseAction).toBe("project");
        expect(state.projectRoot).toBe("/project");
        expect(state.files).toHaveLength(1);
        expect(state.files[0].content).toBe("initial content + unsaved typing");
        expect(state.files[0].isDirty).toBe(true);
        expect(invoke).not.toHaveBeenCalledWith(
          "write_file_if_unmodified",
          expect.anything(),
        );
      } finally {
        registerEditorContentFlush(null);
      }
    });

    it("forceCloseProject discards buffers and clears project state", async () => {
      useDocumentStore.setState({
        projectRoot: "/project",
        files: [
          makeFile({
            id: "main.tex",
            absolutePath: "/project/main.tex",
            content: "edited",
            isDirty: true,
          }),
        ],
        activeFileId: "main.tex",
        initialized: true,
        pendingCloseAction: "project",
      });

      await useDocumentStore.getState().forceCloseProject();

      const state = useDocumentStore.getState();
      expect(state.projectRoot).toBeNull();
      expect(state.files).toEqual([]);
      expect(state.activeFileId).toBe("");
      expect(state.initialized).toBe(false);
      expect(state.pendingCloseAction).toBeNull();
      expect(invoke).not.toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.anything(),
      );
    });
  });

  describe("conflict detection, resolution, and close guard", () => {
    it("computeSha256Hex matches standard FIPS 180-4 SHA-256 test vectors", () => {
      expect(computeSha256Hex("")).toBe(
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      );
      expect(computeSha256Hex("abc")).toBe(
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
    });

    it("saveFile flags conflict and opens modal when write_file_if_unmodified returns WriteConflict", async () => {
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "write_file_if_unmodified") {
          throw {
            kind: "write_conflict",
            disk_content: "external disk version",
            disk_mtime_ms: 9999,
            disk_sha256: computeSha256Hex("external disk version"),
          };
        }
        return undefined;
      });

      useDocumentStore.setState({
        projectRoot: "/project",
        files: [
          makeFile({
            content: "my unsaved edits",
            isDirty: true,
            diskMtimeMs: 1000,
            diskSha256: computeSha256Hex("original base"),
          }),
        ],
        conflictModalOpen: false,
      });

      await useDocumentStore.getState().saveFile("main.tex");

      const state = useDocumentStore.getState();
      expect(state.conflictModalOpen).toBe(true);
      expect(state.files[0].isDirty).toBe(true);
      expect(state.files[0].content).toBe("my unsaved edits");
      expect(state.files[0].conflict?.diskContent).toBe(
        "external disk version",
      );
    });

    it("closeProject guards unsaved buffers and sets pendingCloseAction instead of discarding", () => {
      useDocumentStore.setState({
        projectRoot: "/project",
        files: [makeFile({ isDirty: true, content: "unsaved work" })],
        pendingCloseAction: null,
      });

      useDocumentStore.getState().closeProject();

      const state = useDocumentStore.getState();
      expect(state.projectRoot).toBe("/project");
      expect(state.files[0].content).toBe("unsaved work");
      expect(state.pendingCloseAction).toBe("project");

      // Confirmed forceCloseProject clears project state cleanly.
      state.forceCloseProject();
      expect(useDocumentStore.getState().projectRoot).toBeNull();
      expect(useDocumentStore.getState().pendingCloseAction).toBeNull();
    });

    it("syncs dirty and conflict counts to Rust via set_unsaved_state", () => {
      vi.mocked(invoke).mockClear();
      useDocumentStore.setState({
        files: [
          makeFile({
            isDirty: true,
            conflict: {
              diskContent: "disk",
              detectedAt: 1,
            },
          }),
        ],
      });

      expect(invoke).toHaveBeenCalledWith("set_unsaved_state", {
        dirtyCount: 1,
        conflictCount: 1,
      });
    });
  });
});
