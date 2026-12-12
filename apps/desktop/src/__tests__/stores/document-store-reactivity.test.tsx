import { act, render } from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import { Profiler } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  BibliographyHeader,
  BibliographyPanel,
} from "@/components/workspace/bibliography-panel";
import { CommentsPanel } from "@/components/workspace/comments-panel";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { MasterVariantCard } from "@/components/workspace/resume-organizer/master-variant-card";
import { Sidebar } from "@/components/workspace/sidebar";
import * as bibtexParser from "@/lib/bibtex";
import { useCommentsStore } from "@/stores/comments-store";
import {
  getFileContent,
  getFileContentFromState,
  type ProjectFile,
  useDocumentStore,
} from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useVariantsStore } from "@/stores/variants-store";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "detect_editors") return [];
    return undefined;
  }),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: vi.fn(async () => false),
  mkdir: vi.fn(async () => undefined),
  readTextFile: vi.fn(async () => ""),
  remove: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  writeTextFile: vi.fn(async () => undefined),
}));

vi.mock("@/stores/history-store", () => ({
  useHistoryStore: {
    getState: vi.fn(() => ({
      init: vi.fn(async () => undefined),
      loadSnapshots: vi.fn(async () => undefined),
      createSnapshot: vi.fn(async () => undefined),
      reset: vi.fn(),
    })),
  },
}));

vi.mock("@/stores/claude-chat-store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/stores/claude-chat-store")>();
  return {
    ...actual,
    stopStreamingTab: vi.fn(async () => undefined),
  };
});

function makeFile(
  id: string,
  relativePath: string,
  type: ProjectFile["type"],
  isDirty = false,
): ProjectFile {
  const name = relativePath.split("/").pop() ?? relativePath;
  return {
    id,
    name,
    relativePath,
    absolutePath: `/project/${relativePath}`,
    type,
    isDirty,
  };
}

const SAMPLE_BIB = `@article{knuth1984,
  author = {Donald E. Knuth},
  title = {Literate Programming},
  year = {1984}
}`;

describe("DocumentStore normalized content reactivity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({
      aiAssistEnabled: false,
      aiGrammarHints: false,
      aiPredictiveText: false,
      aiLintFix: false,
      aiSummarize: false,
      aiAutoTitles: false,
    });
    useVariantsStore.setState({
      ownerRoot: "/project",
      activeVariantId: null,
      variants: [],
      selectedVariant: null,
      loading: false,
      switching: false,
    });
    useCommentsStore.setState({
      comments: [
        {
          id: "c-1",
          file_path: "main.tex",
          author: "Reviewer",
          type: "comment",
          comment: "Clarify this paragraph",
          proposed_replacement: null,
          status: "open",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          anchor: {
            quoted_text: "Hello",
            char_start: 0,
            char_end: 5,
            line_start: 1,
            line_end: 1,
          },
          replies: [],
        },
      ],
    });
    useDocumentStore.setState({
      projectRoot: "/project",
      initialized: true,
      activeFileId: "main.tex",
      files: [
        makeFile("main.tex", "main.tex", "tex", true),
        makeFile("refs.bib", "refs.bib", "bib", false),
        makeFile("fig.png", "fig.png", "image", false),
      ],
      fileContents: {
        "main.tex":
          "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}",
        "refs.bib": SAMPLE_BIB,
      },
      imageDataUrls: {
        "fig.png": "data:image/png;base64,AAAA",
      },
      folders: ["images"],
      cursorPosition: 0,
      selectionRange: null,
      compileError: null,
      isCompiling: false,
      compiledPageCounts: new Map(),
    });
  });

  it("keeps files array reference identical (Object.is) on updateFileContent and setContent for an already-dirty file", () => {
    const filesBefore = useDocumentStore.getState().files;
    expect(getFileContent("main.tex")).toContain("Hello");

    useDocumentStore
      .getState()
      .updateFileContent("main.tex", "\\section{Updated 1}");
    const afterUpdate = useDocumentStore.getState();
    expect(Object.is(filesBefore, afterUpdate.files)).toBe(true);
    expect(getFileContentFromState(afterUpdate, "main.tex")).toBe(
      "\\section{Updated 1}",
    );

    useDocumentStore.getState().setContent("\\section{Updated 2}");
    const afterSetContent = useDocumentStore.getState();
    expect(Object.is(filesBefore, afterSetContent.files)).toBe(true);
    expect(getFileContent("main.tex")).toBe("\\section{Updated 2}");
  });

  it("keeps fileContents and imageDataUrls in sync across renameFile, moveFile, deleteFile, deleteFolder, and closeProject", async () => {
    await useDocumentStore.getState().renameFile("main.tex", "paper.tex");
    let state = useDocumentStore.getState();
    expect(state.fileContents["main.tex"]).toBeUndefined();
    expect(state.fileContents["paper.tex"]).toContain("Hello");

    await useDocumentStore.getState().moveFile("fig.png", "images");
    state = useDocumentStore.getState();
    expect(state.imageDataUrls["images/fig.png"]).toBe(
      "data:image/png;base64,AAAA",
    );

    await useDocumentStore.getState().deleteFile("refs.bib");
    state = useDocumentStore.getState();
    expect(state.fileContents["refs.bib"]).toBeUndefined();

    await useDocumentStore.getState().deleteFolder("images");
    state = useDocumentStore.getState();
    expect(state.imageDataUrls["images/fig.png"]).toBeUndefined();

    useDocumentStore.getState().closeProject();
    state = useDocumentStore.getState();
    expect(state.fileContents).toEqual({});
    expect(state.imageDataUrls).toEqual({});
  });

  it("causes zero React commits in Sidebar, BibliographyPanel, BibliographyHeader, CommentRow/CommentsPanel, ProblemsDock, and MasterVariantCard and zero parseBibFile calls during .tex edits", async () => {
    const parseBibSpy = vi.spyOn(bibtexParser, "parseBibFile");
    const commits: Record<string, number> = {
      sidebar: 0,
      bibPanel: 0,
      bibHeader: 0,
      commentsPanel: 0,
      problemsDock: 0,
      masterVariantCard: 0,
    };
    let armed = false;
    const onRender = (id: string) => {
      if (armed) commits[id] += 1;
    };

    await act(async () => {
      render(
        <ThemeProvider attribute="class" defaultTheme="light">
          <TooltipProvider>
            <Profiler id="sidebar" onRender={onRender}>
              <Sidebar />
            </Profiler>
            <Profiler id="bibPanel" onRender={onRender}>
              <BibliographyPanel />
            </Profiler>
            <Profiler id="bibHeader" onRender={onRender}>
              <BibliographyHeader />
            </Profiler>
            <Profiler id="commentsPanel" onRender={onRender}>
              <CommentsPanel />
            </Profiler>
            <Profiler id="problemsDock" onRender={onRender}>
              <ProblemsDock isOpen={true} onToggle={() => {}} />
            </Profiler>
            <Profiler id="masterVariantCard" onRender={onRender}>
              <MasterVariantCard />
            </Profiler>
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    parseBibSpy.mockClear();
    armed = true;

    act(() => {
      for (let i = 1; i <= 5; i++) {
        useDocumentStore
          .getState()
          .updateFileContent(
            "main.tex",
            `\\documentclass{article}\n\\begin{document}\nEdit ${i}\n\\end{document}`,
          );
      }
    });

    expect(commits).toEqual({
      sidebar: 0,
      bibPanel: 0,
      bibHeader: 0,
      commentsPanel: 0,
      problemsDock: 0,
      masterVariantCard: 0,
    });
    expect(parseBibSpy).toHaveBeenCalledTimes(0);

    // Editing a .bib file updates BibliographyPanel & BibliographyHeader,
    // and parseBibFile is called only once per .bib change (cached across both).
    act(() => {
      useDocumentStore
        .getState()
        .updateFileContent(
          "refs.bib",
          `${SAMPLE_BIB}\n@book{lamport1994,\n  author = {Leslie Lamport},\n  title = {LaTeX},\n  year = {1994}\n}`,
        );
    });

    expect(parseBibSpy).toHaveBeenCalledTimes(1);
    expect(commits.bibPanel).toBeGreaterThan(0);
    expect(commits.bibHeader).toBeGreaterThan(0);
    expect(commits.commentsPanel).toBe(0);
    expect(commits.problemsDock).toBe(0);
    expect(commits.masterVariantCard).toBe(0);
  });
});
