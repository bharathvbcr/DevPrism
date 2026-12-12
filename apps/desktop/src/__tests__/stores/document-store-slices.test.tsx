import { Profiler } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { invoke } from "@tauri-apps/api/core";
import {
  readTextFile,
  remove,
  rename,
  writeTextFile,
} from "@tauri-apps/plugin-fs";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";
import { useCommentsStore } from "@/stores/comments-store";
import { useSettingsStore } from "@/stores/settings-store";
import * as bibtex from "@/lib/bibtex";
import { Sidebar, sidebarTreeHelpers } from "@/components/workspace/sidebar";
import {
  BibliographyHeader,
  BibliographyPanel,
} from "@/components/workspace/bibliography-panel";
import { CommentsPanel } from "@/components/workspace/comments-panel";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { MasterVariantCard } from "@/components/workspace/resume-organizer/master-variant-card";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("1.4.0-test"),
}));

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  const id = overrides.id ?? overrides.relativePath ?? "main.tex";
  return {
    id,
    name: overrides.name ?? id.split("/").pop() ?? id,
    relativePath: overrides.relativePath ?? id,
    absolutePath: overrides.absolutePath ?? `/project/${id}`,
    type: overrides.type ?? "tex",
    content:
      "content" in overrides
        ? overrides.content
        : "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n",
    isDirty: overrides.isDirty ?? false,
    ...(overrides.fileSize !== undefined
      ? { fileSize: overrides.fileSize }
      : {}),
    ...(overrides.dataUrl !== undefined ? { dataUrl: overrides.dataUrl } : {}),
  };
}

const SAMPLE_BIB = `@article{knuth1984,
  author = {Donald E. Knuth},
  title = {Literate Programming},
  journal = {The Computer Journal},
  year = {1984}
}
`;

describe("document-store normalized slices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({
      aiAssistEnabled: false,
      aiCommentAssist: false,
      aiBibAssist: false,
      aiAutoTitles: false,
    });
    useDocumentStore.setState({
      projectRoot: "/project",
      files: [
        makeFile({ id: "main.tex", isDirty: false }),
        makeFile({
          id: "chapters/intro.tex",
          name: "intro.tex",
          relativePath: "chapters/intro.tex",
          content: "\\section{Intro}\nBody text.\n",
          isDirty: false,
        }),
        makeFile({
          id: "refs.bib",
          name: "refs.bib",
          relativePath: "refs.bib",
          type: "bib",
          content: SAMPLE_BIB,
          isDirty: false,
        }),
        makeFile({
          id: "fig.png",
          name: "fig.png",
          relativePath: "fig.png",
          type: "image",
          content: undefined,
          isDirty: false,
        }),
      ],
      folders: ["chapters"],
      activeFileId: "main.tex",
      cursorPosition: 25,
      selectionRange: null,
      compileError: null,
      initialized: true,
    });
  });

  it("populates fileMetadata without content or dataUrl and keeps fileContents in sync", () => {
    const state = useDocumentStore.getState();
    expect(state.fileMetadata).toHaveLength(4);
    for (const meta of state.fileMetadata) {
      expect("content" in meta).toBe(false);
      expect("dataUrl" in meta).toBe(false);
    }
    expect(state.fileContents["main.tex"]).toContain(
      "\\documentclass{article}",
    );
    expect(state.fileContents["refs.bib"]).toBe(SAMPLE_BIB);
    expect("fig.png" in state.fileContents).toBe(false);
    expect(state.bibFiles.map((f) => f.id)).toEqual(["refs.bib"]);
  });

  it("preserves fileMetadata, bibFiles, compileRoots, and resolvedRootByFile references across content-only edits when isDirty is unchanged", async () => {
    // First edit transitions isDirty false -> true (metadata SHOULD update)
    const initialMeta = useDocumentStore.getState().fileMetadata;
    useDocumentStore
      .getState()
      .updateFileContent(
        "main.tex",
        "\\documentclass{article}\n\\begin{document}\nEdit 1\n\\end{document}\n",
      );
    const dirtyMeta = useDocumentStore.getState().fileMetadata;
    expect(dirtyMeta).not.toBe(initialMeta);
    expect(dirtyMeta.find((f) => f.id === "main.tex")?.isDirty).toBe(true);

    const bibRef = useDocumentStore.getState().bibFiles;
    const rootsRef = useDocumentStore.getState().compileRoots;
    const resolvedRef = useDocumentStore.getState().resolvedRootByFile;

    // Subsequent updateFileContent on already-dirty file
    useDocumentStore
      .getState()
      .updateFileContent(
        "main.tex",
        "\\documentclass{article}\n\\begin{document}\nEdit 2\n\\end{document}\n",
      );
    expect(useDocumentStore.getState().fileMetadata).toBe(dirtyMeta);
    expect(useDocumentStore.getState().bibFiles).toBe(bibRef);
    expect(useDocumentStore.getState().compileRoots).toBe(rootsRef);
    expect(useDocumentStore.getState().resolvedRootByFile).toBe(resolvedRef);

    // setContent on already-dirty active file
    useDocumentStore
      .getState()
      .setContent(
        "\\documentclass{article}\n\\begin{document}\nEdit 3\n\\end{document}\n",
      );
    expect(useDocumentStore.getState().fileMetadata).toBe(dirtyMeta);
    expect(useDocumentStore.getState().bibFiles).toBe(bibRef);

    // insertAtCursor on already-dirty active file
    useDocumentStore.getState().insertAtCursor(" more");
    expect(useDocumentStore.getState().fileMetadata).toBe(dirtyMeta);

    // replaceSelection on already-dirty active file
    useDocumentStore.getState().replaceSelection(0, 0, "% comment\n");
    expect(useDocumentStore.getState().fileMetadata).toBe(dirtyMeta);

    // findAndReplace on already-dirty active file
    expect(useDocumentStore.getState().findAndReplace("Edit 3", "Edit 4")).toBe(
      true,
    );
    expect(useDocumentStore.getState().fileMetadata).toBe(dirtyMeta);

    // updateImageDataUrl does not change metadata
    useDocumentStore
      .getState()
      .updateImageDataUrl("fig.png", "data:image/png;base64,abc");
    expect(useDocumentStore.getState().fileMetadata).toBe(dirtyMeta);

    // loadFileContent on an unloaded large file does not change metadata
    useDocumentStore.setState({
      files: [
        ...useDocumentStore.getState().files,
        makeFile({
          id: "large.txt",
          name: "large.txt",
          relativePath: "large.txt",
          type: "other",
          content: undefined,
          fileSize: 5_000_000,
        }),
      ],
    });
    const metaWithLarge = useDocumentStore.getState().fileMetadata;
    vi.mocked(readTextFile).mockResolvedValueOnce("loaded large content");
    await useDocumentStore.getState().loadFileContent("large.txt");
    expect(useDocumentStore.getState().fileMetadata).toBe(metaWithLarge);
    expect(useDocumentStore.getState().fileContents["large.txt"]).toBe(
      "loaded large content",
    );
  });

  it("updates fileMetadata when files are added, renamed, moved, deleted, saved, or first marked dirty, and updates bibFiles on .bib edits", async () => {
    vi.mocked(writeTextFile).mockResolvedValue(undefined);
    vi.mocked(rename).mockResolvedValue(undefined);
    vi.mocked(remove).mockResolvedValue(undefined);
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "path_exists") return false;
      return undefined;
    });

    // 1. Add file
    const beforeAdd = useDocumentStore.getState().fileMetadata;
    useDocumentStore.getState().addFile({
      name: "extra.tex",
      relativePath: "extra.tex",
      absolutePath: "/project/extra.tex",
      type: "tex",
      content: "% extra",
    });
    const afterAdd = useDocumentStore.getState().fileMetadata;
    expect(afterAdd).not.toBe(beforeAdd);
    expect(afterAdd.some((f) => f.id === "extra.tex")).toBe(true);

    // 2. Rename file
    await useDocumentStore.getState().renameFile("extra.tex", "renamed.tex");
    const afterRename = useDocumentStore.getState().fileMetadata;
    expect(afterRename).not.toBe(afterAdd);
    expect(afterRename.some((f) => f.id === "renamed.tex")).toBe(true);
    expect(afterRename.some((f) => f.id === "extra.tex")).toBe(false);

    // 3. Move file
    await useDocumentStore.getState().moveFile("renamed.tex", "chapters");
    const afterMove = useDocumentStore.getState().fileMetadata;
    expect(afterMove).not.toBe(afterRename);
    expect(afterMove.some((f) => f.id === "chapters/renamed.tex")).toBe(true);

    // 4. Delete file
    await useDocumentStore.getState().deleteFile("chapters/renamed.tex");
    const afterDelete = useDocumentStore.getState().fileMetadata;
    expect(afterDelete).not.toBe(afterMove);
    expect(afterDelete.some((f) => f.id === "chapters/renamed.tex")).toBe(
      false,
    );

    // 5. Mark dirty then save
    useDocumentStore
      .getState()
      .updateFileContent(
        "main.tex",
        "\\documentclass{article}\n\\begin{document}\nDirty\n\\end{document}\n",
      );
    const afterDirty = useDocumentStore.getState().fileMetadata;
    expect(afterDirty).not.toBe(afterDelete);
    expect(afterDirty.find((f) => f.id === "main.tex")?.isDirty).toBe(true);

    await useDocumentStore.getState().saveFile("main.tex");
    const afterSave = useDocumentStore.getState().fileMetadata;
    expect(afterSave).not.toBe(afterDirty);
    expect(afterSave.find((f) => f.id === "main.tex")?.isDirty).toBe(false);

    // 6. Edit .bib file updates bibFiles
    const bibBefore = useDocumentStore.getState().bibFiles;
    const updatedBib = `${SAMPLE_BIB}\n@book{lamport1994,\n  author = {Leslie Lamport},\n  title = {LaTeX},\n  year = {1994}\n}\n`;
    useDocumentStore.getState().updateFileContent("refs.bib", updatedBib);
    const bibAfter = useDocumentStore.getState().bibFiles;
    expect(bibAfter).not.toBe(bibBefore);
    expect(bibAfter[0].content).toBe(updatedBib);
  });

  it("does not re-render unrelated panels or call buildFileTree/parseBibFile during repeated edits to an already-dirty .tex file", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "detect_editors") return [];
      return undefined;
    });

    useCommentsStore.setState({
      comments: [
        {
          id: "c1",
          file_path: "main.tex",
          author: "human",
          type: "comment",
          status: "open",
          comment: "Tighten this intro paragraph.",
          proposed_replacement: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          anchor: {
            line_start: 1,
            line_end: 1,
            char_start: 0,
            char_end: 10,
            quoted_text: "Hello",
          },
          replies: [],
        },
      ],
      loading: false,
      error: null,
    });

    // Start with main.tex already dirty (as happens after the first keystroke)
    useDocumentStore
      .getState()
      .updateFileContent(
        "main.tex",
        "\\documentclass{article}\n\\begin{document}\nInitial dirty edit\n\\end{document}\n",
      );

    const buildTreeSpy = vi.spyOn(sidebarTreeHelpers, "buildFileTree");
    const parseBibSpy = vi.spyOn(bibtex, "parseBibFile");

    const commits = {
      armed: false,
      sidebar: 0,
      bibHeader: 0,
      bibPanel: 0,
      comments: 0,
      problems: 0,
      masterCard: 0,
    };

    const onRenderFor = (key: Exclude<keyof typeof commits, "armed">) => () => {
      if (commits.armed) commits[key] += 1;
    };

    await act(async () => {
      render(
        <ThemeProvider attribute="class" defaultTheme="light">
          <TooltipProvider>
            <Profiler id="sidebar" onRender={onRenderFor("sidebar")}>
              <Sidebar />
            </Profiler>
            <Profiler id="bib-header" onRender={onRenderFor("bibHeader")}>
              <BibliographyHeader />
            </Profiler>
            <Profiler id="bib-panel" onRender={onRenderFor("bibPanel")}>
              <BibliographyPanel />
            </Profiler>
            <Profiler id="comments" onRender={onRenderFor("comments")}>
              <CommentsPanel />
            </Profiler>
            <Profiler id="problems" onRender={onRenderFor("problems")}>
              <ProblemsDock isOpen={true} onToggle={() => {}} />
            </Profiler>
            <Profiler id="master-card" onRender={onRenderFor("masterCard")}>
              <MasterVariantCard />
            </Profiler>
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    // Clear initial mount calls and arm commit counters
    buildTreeSpy.mockClear();
    parseBibSpy.mockClear();
    commits.armed = true;

    // Trigger repeated updateFileContent calls on the already-dirty .tex file
    await act(async () => {
      for (let i = 1; i <= 5; i++) {
        useDocumentStore
          .getState()
          .updateFileContent(
            "main.tex",
            `\\documentclass{article}\n\\begin{document}\nTyping iteration ${i}\n\\end{document}\n`,
          );
      }
    });

    expect(commits.sidebar).toBe(0);
    expect(commits.bibHeader).toBe(0);
    expect(commits.bibPanel).toBe(0);
    expect(commits.comments).toBe(0);
    expect(commits.problems).toBe(0);
    expect(commits.masterCard).toBe(0);
    expect(buildTreeSpy).not.toHaveBeenCalled();
    expect(parseBibSpy).not.toHaveBeenCalled();

    // Editing a .bib file SHOULD update BibliographyHeader and BibliographyPanel
    await act(async () => {
      useDocumentStore
        .getState()
        .updateFileContent(
          "refs.bib",
          `${SAMPLE_BIB}\n@article{turing1950,\n  author={Alan Turing},\n  title={Computing Machinery},\n  year={1950}\n}\n`,
        );
    });
    expect(commits.bibHeader).toBeGreaterThan(0);
    expect(commits.bibPanel).toBeGreaterThan(0);
    expect(parseBibSpy).toHaveBeenCalled();

    buildTreeSpy.mockRestore();
    parseBibSpy.mockRestore();
  });
});
