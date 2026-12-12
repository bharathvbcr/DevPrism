import { Profiler } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  BibliographyHeader,
  BibliographyPanel,
} from "@/components/workspace/bibliography-panel";
import { CommentsPanel } from "@/components/workspace/comments-panel";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { MasterVariantCard } from "@/components/workspace/resume-organizer/master-variant-card";
import { Sidebar } from "@/components/workspace/sidebar";
import * as bibtex from "@/lib/bibtex";
import { useCommentsStore } from "@/stores/comments-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useVariantsStore } from "@/stores/variants-store";

const INITIAL_BIB = `@article{knuth1984,
  author = {Donald E. Knuth},
  title = {Literate Programming},
  journal = {The Computer Journal},
  year = {1984}
}
`;

const UPDATED_BIB = `${INITIAL_BIB}
@book{lamport1994,
  author = {Leslie Lamport},
  title = {LaTeX: A Document Preparation System},
  year = {1994}
}
`;

function seedStores() {
  useSettingsStore.setState({
    aiAssistEnabled: false,
    aiBibAssist: false,
    aiCommentAssist: false,
    aiGrammarHints: false,
    aiPredictiveText: false,
    aiLintFix: false,
    aiSummarize: false,
    aiAutoTitles: false,
  });

  useVariantsStore.setState({
    activeVariantId: null,
  });

  useDocumentStore.setState({
    projectRoot: "/tmp/devprism-selector-test",
    initialized: true,
    activeFileId: "main.tex",
    compileError: null,
    files: [
      {
        id: "main.tex",
        name: "main.tex",
        relativePath: "main.tex",
        absolutePath: "/tmp/devprism-selector-test/main.tex",
        type: "tex",
        content:
          "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n",
        isDirty: true,
      },
      {
        id: "references.bib",
        name: "references.bib",
        relativePath: "references.bib",
        absolutePath: "/tmp/devprism-selector-test/references.bib",
        type: "bib",
        content: INITIAL_BIB,
        isDirty: false,
      },
    ],
    folders: [],
    compiledPageCounts: new Map(),
    cursorPosition: 0,
  });

  useCommentsStore.setState({
    projectRoot: "/tmp/devprism-selector-test",
    loading: false,
    error: null,
    comments: [
      {
        id: "c-1",
        file_path: "main.tex",
        author: "user",
        type: "comment",
        status: "open",
        comment: "Tighten this intro",
        proposed_replacement: null,
        anchor: {
          line_start: 3,
          line_end: 3,
          char_start: 40,
          char_end: 45,
          quoted_text: "Hello",
        },
        replies: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ],
  });
}

describe("Narrowed Zustand selectors during typing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    seedStores();
  });

  afterEach(() => {
    cleanup();
  });

  it("causes zero React commits and zero parseBibFile calls during repeated .tex edits on an already-dirty file", async () => {
    const parseSpy = vi.spyOn(bibtex, "parseBibFile");

    const commits: Record<string, number> = {
      sidebar: 0,
      bibliographyPanel: 0,
      bibliographyHeader: 0,
      commentsPanel: 0,
      problemsDock: 0,
      masterVariantCard: 0,
    };
    let armed = false;

    const track = (key: keyof typeof commits) => () => {
      if (armed) commits[key] += 1;
    };

    await act(async () => {
      render(
        <ThemeProvider attribute="class" defaultTheme="light">
          <TooltipProvider>
            <Profiler id="sidebar" onRender={track("sidebar")}>
              <Sidebar />
            </Profiler>
            <Profiler
              id="bibliography-header"
              onRender={track("bibliographyHeader")}
            >
              <BibliographyHeader />
            </Profiler>
            <Profiler
              id="bibliography-panel"
              onRender={track("bibliographyPanel")}
            >
              <BibliographyPanel />
            </Profiler>
            <Profiler id="comments-panel" onRender={track("commentsPanel")}>
              <CommentsPanel />
            </Profiler>
            <Profiler id="problems-dock" onRender={track("problemsDock")}>
              <ProblemsDock isOpen={true} onToggle={() => {}} />
            </Profiler>
            <Profiler
              id="master-variant-card"
              onRender={track("masterVariantCard")}
            >
              <MasterVariantCard />
            </Profiler>
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    // Let mount effects settle before arming commit counters
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    parseSpy.mockClear();
    armed = true;

    for (let i = 0; i < 5; i++) {
      act(() => {
        useDocumentStore
          .getState()
          .updateFileContent(
            "main.tex",
            `\\documentclass{article}\n\\begin{document}\nHello ${i}\n\\end{document}\n`,
          );
      });
    }

    armed = false;

    expect(commits.sidebar).toBe(0);
    expect(commits.bibliographyPanel).toBe(0);
    expect(commits.bibliographyHeader).toBe(0);
    expect(commits.commentsPanel).toBe(0);
    expect(commits.problemsDock).toBe(0);
    expect(commits.masterVariantCard).toBe(0);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("updates BibliographyPanel entries and BibliographyHeader badge count when a .bib file is edited", async () => {
    await act(async () => {
      render(
        <ThemeProvider attribute="class" defaultTheme="light">
          <TooltipProvider>
            <BibliographyHeader />
            <BibliographyPanel />
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText(/Literate Programming/)).toBeInTheDocument();
    expect(
      screen.queryByText(/LaTeX: A Document Preparation System/),
    ).not.toBeInTheDocument();

    act(() => {
      useDocumentStore
        .getState()
        .updateFileContent("references.bib", UPDATED_BIB);
    });

    expect(screen.getByText("2")).toBeInTheDocument();
    expect(
      screen.getByText(/LaTeX: A Document Preparation System/),
    ).toBeInTheDocument();
  });
});
