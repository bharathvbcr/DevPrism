import { describe, it, expect, beforeEach, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  readTextFile,
  remove,
  rename,
  writeTextFile,
} from "@tauri-apps/plugin-fs";
import {
  useDocumentStore,
  registerEditorContentFlush,
  getCurrentPdfBytes,
  getCurrentPdfRootId,
  clearPdfBytesCache,
  type ProjectFile,
} from "@/stores/document-store";
import { setCompileRootPreference } from "@/lib/compile-root-preference";
import { LARGE_FILE_THRESHOLD } from "@/lib/tauri/fs";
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
      vi.mocked(writeTextFile).mockResolvedValue(undefined);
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

      expect(writeTextFile).toHaveBeenCalledWith("/work/old/main.tex", "dirty");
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
      vi.mocked(writeTextFile).mockClear();
      vi.mocked(writeTextFile).mockResolvedValue(undefined);
    });

    it("saves a dirty file with content to disk", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: true, content: "saved content" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(writeTextFile).toHaveBeenCalledWith(
        "/project/main.tex",
        "saved content",
      );
      expect(useDocumentStore.getState().files[0].isDirty).toBe(false);
    });

    it("saves a dirty file with empty string content (regression: empty content is not falsy-skipped)", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: true, content: "" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(writeTextFile).toHaveBeenCalledWith("/project/main.tex", "");
      expect(useDocumentStore.getState().files[0].isDirty).toBe(false);
    });

    it("skips saving when content is null", async () => {
      useDocumentStore.setState({
        files: [
          makeFile({ isDirty: true, content: null as unknown as string }),
        ],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(writeTextFile).not.toHaveBeenCalled();
    });

    it("skips saving when file is not dirty", async () => {
      useDocumentStore.setState({
        files: [makeFile({ isDirty: false, content: "clean" })],
      });
      await useDocumentStore.getState().saveFile("main.tex");
      expect(writeTextFile).not.toHaveBeenCalled();
    });
  });

  describe("saveAllFiles", () => {
    beforeEach(() => {
      vi.mocked(writeTextFile).mockClear();
      vi.mocked(writeTextFile).mockResolvedValue(undefined);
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
      expect(writeTextFile).toHaveBeenCalledTimes(1);
      expect(writeTextFile).toHaveBeenCalledWith(
        "/project/main.tex",
        "dirty content",
      );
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
      expect(writeTextFile).toHaveBeenCalledTimes(2);
      expect(writeTextFile).toHaveBeenCalledWith("/project/main.tex", "");
      expect(writeTextFile).toHaveBeenCalledWith("/project/slide.tex", "");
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
      expect(writeTextFile).not.toHaveBeenCalled();
    });
  });

  describe("save dirty-clear race", () => {
    beforeEach(() => {
      vi.mocked(writeTextFile).mockClear();
      vi.mocked(writeTextFile).mockResolvedValue(undefined);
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
      vi.mocked(writeTextFile).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveWrite = resolve;
          }),
      );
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
      vi.mocked(writeTextFile).mockImplementation(async (path) => {
        if (path === "/project/main.tex") {
          await staleGate;
        }
      });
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

      expect(writeTextFile).toHaveBeenCalledWith(
        "/project/main.tex",
        "editing...",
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

      // Only locked.tex should have been read; dirty.tex and large data.txt skipped
      expect(readTextFile).toHaveBeenCalledTimes(1);
      expect(readTextFile).toHaveBeenCalledWith("/project/locked.tex");

      const state = useDocumentStore.getState();
      expect(state.files.map((f) => f.id)).toEqual([
        "dirty.tex",
        "data.txt",
        "locked.tex",
        "deleted-dirty.tex",
      ]);
      expect(state.files[0]).toBe(dirtyExisting);
      expect(state.files[1]).toBe(largeOther);
      expect(state.files[2]).toBe(unreadableExisting);
      expect(state.files[3]).toBe(deletedDirty);
      // Everything reused its existing reference -> no commit
      expect(state.contentGeneration).toBe(3);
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

  describe("refreshFiles metadata gating and parallel reads", () => {
    it("skips readTextFile, preserves files array reference, and leaves contentGeneration unchanged when mtimeMs and fileSize match", async () => {
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "allow_project_directory") return undefined;
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "main.tex",
                absolutePath: "/project/main.tex",
                type: "tex",
                fileSize: 120,
                mtimeMs: 1_700_000_001_000,
              },
              {
                relativePath: "chapters/intro.tex",
                absolutePath: "/project/chapters/intro.tex",
                type: "tex",
                fileSize: 240,
                mtimeMs: 1_700_000_002_000,
              },
              {
                relativePath: "figure.png",
                absolutePath: "/project/figure.png",
                type: "image",
                fileSize: 4096,
                mtimeMs: 1_700_000_003_000,
              },
            ],
            folders: ["chapters"],
          };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockImplementation(
        async (path) => `content:${String(path)}`,
      );

      await useDocumentStore.getState().openProject("/project");
      vi.mocked(readTextFile).mockClear();

      const beforeState = useDocumentStore.getState();
      const filesRefBefore = beforeState.files;
      const foldersRefBefore = beforeState.folders;
      const genBefore = beforeState.contentGeneration;

      let subscriberCalls = 0;
      const unsub = useDocumentStore.subscribe(() => {
        subscriberCalls += 1;
      });

      await useDocumentStore.getState().refreshFiles();
      unsub();

      const afterState = useDocumentStore.getState();
      expect(readTextFile).not.toHaveBeenCalled();
      expect(afterState.files).toBe(filesRefBefore);
      expect(afterState.folders).toBe(foldersRefBefore);
      expect(afterState.contentGeneration).toBe(genBefore);
      expect(subscriberCalls).toBe(0);
    });

    it("reads only affected non-dirty files with bounded concurrency-8 on mtimeMs/fileSize/add/delete changes and increments contentGeneration by 1", async () => {
      const baseMtime = 1_700_000_000_000;
      const diskFiles = Array.from({ length: 20 }, (_, i) => ({
        relativePath: i === 0 ? "main.tex" : `chapters/ch${i}.tex`,
        absolutePath: `/project/${i === 0 ? "main.tex" : `chapters/ch${i}.tex`}`,
        type: "tex" as const,
        fileSize: 100 + i,
        mtimeMs: baseMtime + i * 1000,
      }));
      const diskContents = new Map<string, string>(
        diskFiles.map((f, i) => [f.absolutePath, `initial-${i}`]),
      );

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "allow_project_directory") return undefined;
        if (cmd === "scan_project_folder") {
          return {
            files: diskFiles.map((f) => ({ ...f })),
            folders: ["chapters"],
          };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockImplementation(async (path) => {
        return diskContents.get(String(path)) ?? "";
      });

      await useDocumentStore.getState().openProject("/project");

      // Mark ch1 dirty with unsaved user edits — must remain untouched even if disk mtime changes.
      useDocumentStore
        .getState()
        .updateFileContent("chapters/ch1.tex", "unsaved-edit");
      const filesBefore = useDocumentStore.getState().files;
      const unchangedFileRef = filesBefore.find(
        (f) => f.id === "chapters/ch15.tex",
      );
      const dirtyFileRef = filesBefore.find((f) => f.id === "chapters/ch1.tex");
      const genBefore = useDocumentStore.getState().contentGeneration;

      // Modify 10 files via mtimeMs, 1 file via fileSize, add 2 new files, delete 1 file, and bump dirty ch1 on disk.
      diskFiles[1]!.mtimeMs += 5000; // dirty ch1 — should NOT be read
      diskContents.set(diskFiles[1]!.absolutePath, "disk-overwrite-ignored");

      for (let i = 2; i <= 11; i++) {
        diskFiles[i]!.mtimeMs += 5000;
        diskContents.set(diskFiles[i]!.absolutePath, `updated-mtime-${i}`);
      }
      diskFiles[12]!.fileSize += 42;
      diskContents.set(diskFiles[12]!.absolutePath, "updated-size-12");

      // Delete ch19
      diskFiles.pop();

      // Add 2 new files
      for (const name of ["chapters/new1.tex", "chapters/new2.tex"]) {
        const abs = `/project/${name}`;
        diskFiles.push({
          relativePath: name,
          absolutePath: abs,
          type: "tex",
          fileSize: 50,
          mtimeMs: baseMtime + 99_000,
        });
        diskContents.set(abs, `added-${name}`);
      }

      vi.mocked(readTextFile).mockClear();
      let inFlight = 0;
      let maxInFlight = 0;
      const readPaths: string[] = [];
      vi.mocked(readTextFile).mockImplementation(async (path) => {
        const p = String(path);
        readPaths.push(p);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return diskContents.get(p) ?? "";
      });

      await useDocumentStore.getState().refreshFiles();

      const afterState = useDocumentStore.getState();
      // 10 mtime-changed + 1 size-changed + 2 added = 13 reads (0 for unchanged or dirty)
      expect(readPaths).toHaveLength(13);
      expect(readPaths).not.toContain("/project/chapters/ch1.tex");
      expect(readPaths).not.toContain("/project/chapters/ch15.tex");
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(8);

      expect(afterState.contentGeneration).toBe(genBefore + 1);
      // Unchanged and dirty entries preserve their exact object references
      expect(afterState.files.find((f) => f.id === "chapters/ch15.tex")).toBe(
        unchangedFileRef,
      );
      expect(afterState.files.find((f) => f.id === "chapters/ch1.tex")).toBe(
        dirtyFileRef,
      );
      expect(
        afterState.files.find((f) => f.id === "chapters/ch1.tex")?.content,
      ).toBe("unsaved-edit");
      expect(
        afterState.files.find((f) => f.id === "chapters/ch2.tex")?.content,
      ).toBe("updated-mtime-2");
      expect(
        afterState.files.find((f) => f.id === "chapters/ch12.tex")?.content,
      ).toBe("updated-size-12");
      expect(
        afterState.files.find((f) => f.id === "chapters/new1.tex")?.content,
      ).toBe("added-chapters/new1.tex");
      expect(
        afterState.files.find((f) => f.id === "chapters/ch19.tex"),
      ).toBeUndefined();
    });

    it("falls back to content equality when mtimeMs is omitted (browser projects) and skips set/contentGeneration when content matches", async () => {
      let diskContent = "\\documentclass{article}\nHello";
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "allow_project_directory") return undefined;
        if (cmd === "scan_project_folder") {
          return {
            files: [
              {
                relativePath: "main.tex",
                absolutePath: "/project/main.tex",
                type: "tex",
                fileSize: 0,
                // mtimeMs intentionally omitted (browser project fallback)
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });
      vi.mocked(readTextFile).mockImplementation(async () => diskContent);

      await useDocumentStore.getState().openProject("/project");
      vi.mocked(readTextFile).mockClear();

      const filesBefore = useDocumentStore.getState().files;
      const genBefore = useDocumentStore.getState().contentGeneration;
      let subscriberCalls = 0;
      const unsub = useDocumentStore.subscribe(() => {
        subscriberCalls += 1;
      });

      // First refresh: mtimeMs is absent, so file is read, but content matches -> no set()
      await useDocumentStore.getState().refreshFiles();
      expect(readTextFile).toHaveBeenCalledTimes(1);
      expect(useDocumentStore.getState().files).toBe(filesBefore);
      expect(useDocumentStore.getState().contentGeneration).toBe(genBefore);
      expect(subscriberCalls).toBe(0);

      // Second refresh: content changed on disk -> commits and increments contentGeneration by 1
      diskContent = "\\documentclass{article}\nUpdated";
      await useDocumentStore.getState().refreshFiles();
      unsub();

      expect(readTextFile).toHaveBeenCalledTimes(2);
      expect(useDocumentStore.getState().files[0]?.content).toBe(diskContent);
      expect(useDocumentStore.getState().contentGeneration).toBe(genBefore + 1);
      expect(subscriberCalls).toBe(1);
    });

    it("aborts without committing if a newer openProject supersedes an in-flight refreshFiles", async () => {
      let releaseRefreshRead!: () => void;
      const refreshReadGate = new Promise<void>((resolve) => {
        releaseRefreshRead = resolve;
      });
      let projectAOpenDone = false;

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
                  fileSize: 10,
                  mtimeMs: projectAOpenDone ? 2000 : 1000,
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
                fileSize: 12,
                mtimeMs: 3000,
              },
            ],
            folders: [],
          };
        }
        return undefined as never;
      });

      vi.mocked(readTextFile).mockImplementation(async (path) => {
        if (String(path) === "/proj-a/a.tex" && projectAOpenDone) {
          await refreshReadGate;
          return "stale-proj-a-content";
        }
        return `content:${String(path)}`;
      });

      await useDocumentStore.getState().openProject("/proj-a");
      projectAOpenDone = true;

      // Start refreshFiles on /proj-a (will suspend inside readTextFile)
      const refreshPromise = useDocumentStore.getState().refreshFiles();
      // Open /proj-b while /proj-a refresh is in flight
      await useDocumentStore.getState().openProject("/proj-b");
      const genAfterOpenB = useDocumentStore.getState().contentGeneration;

      // Now let the stale /proj-a read resolve
      releaseRefreshRead();
      await refreshPromise;

      const finalState = useDocumentStore.getState();
      expect(finalState.projectRoot).toBe("/proj-b");
      expect(finalState.files.map((f) => f.relativePath)).toEqual(["b.tex"]);
      expect(finalState.contentGeneration).toBe(genAfterOpenB);
    });
  });
});
