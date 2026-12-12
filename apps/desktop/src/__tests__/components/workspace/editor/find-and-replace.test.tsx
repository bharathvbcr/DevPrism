import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import {
  search,
  SearchQuery,
  setSearchQuery as setSearchQueryEffect,
  replaceAll,
} from "@codemirror/search";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { LatexEditor } from "@/components/workspace/editor/latex-editor";
import { SearchPanel } from "@/components/workspace/editor/search-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { expandSearchTerms } from "@/lib/ai-assist";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "detect_editors") return [];
    return null;
  }),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    openDocument: vi.fn().mockResolvedValue({ docId: 1, pageCount: 0 }),
    closeDocument: vi.fn().mockResolvedValue(undefined),
    getPageSizes: vi.fn().mockResolvedValue([]),
    renderPage: vi.fn().mockResolvedValue(null),
    searchText: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getCachedDocument: vi.fn(() => null),
  getOrOpenDocument: vi.fn().mockResolvedValue({
    docId: 1,
    pageCount: 0,
    pageSizes: [],
  }),
  releaseDocument: vi.fn(),
}));

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: vi.fn(() => true),
  expandSearchTerms: vi.fn().mockResolvedValue(["alternative"]),
  autocompleteLatex: vi.fn().mockResolvedValue(""),
  fixLintError: vi.fn().mockResolvedValue(""),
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

const dummyPdfBytes = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

function setupTexDocument(content = "alpha Beta alpha\nalphabet alpha\n") {
  useSettingsStore.setState({
    vimMode: false,
    spellCheck: false,
    aiAssistEnabled: false,
    aiGrammarHints: false,
    aiPredictiveText: false,
    aiLintFix: false,
    aiSummarize: false,
    aiSemanticSearch: true,
    aiSnippetFill: false,
  });

  documentBufferRegistry.clear();
  documentBufferRegistry.loadBuffer("main_tex", content);
  useDocumentStore.setState({
    projectRoot: "/mock/project",
    activeFileId: "main_tex",
    files: [
      {
        id: "main_tex",
        name: "main.tex",
        relativePath: "main.tex",
        absolutePath: "/mock/project/main.tex",
        type: "tex",
      },
    ],
  });
}

function renderWithProviders(ui: React.ReactElement) {
  return render(<TooltipProvider>{ui}</TooltipProvider>);
}

describe("PDF shortcut scoping and Editor Find & Replace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    }
    if (typeof globalThis.IntersectionObserver === "undefined") {
      globalThis.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof IntersectionObserver;
    }
    setupTexDocument();
  });

  it("routes Cmd/Ctrl+F to PdfViewer only when focus is inside the PDF pane", async () => {
    const { container } = renderWithProviders(
      <div>
        <LatexEditor />
        <PdfViewer
          data={dummyPdfBytes}
          scale={1}
          rootFileId="main_tex"
          isActive
        />
      </div>,
    );

    const pdfScrollable = container.querySelector<HTMLElement>(
      '[data-local-zoom-shortcuts="true"]',
    );
    expect(pdfScrollable).not.toBeNull();

    // 1. Focus inside PDF pane -> Cmd+F opens PDF search, NOT editor search.
    pdfScrollable!.focus();
    fireEvent.keyDown(pdfScrollable!, { key: "f", metaKey: true });

    expect(
      await screen.findByPlaceholderText("Find in document"),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Search in file")).not.toBeInTheDocument();

    // 2. Escape when focus is outside PDF does NOT close PDF search.
    const externalButton = document.createElement("button");
    document.body.appendChild(externalButton);
    externalButton.focus();
    fireEvent.keyDown(externalButton, { key: "Escape" });
    expect(screen.getByPlaceholderText("Find in document")).toBeInTheDocument();

    // 3. Escape when focus is inside PDF closes PDF search.
    pdfScrollable!.focus();
    fireEvent.keyDown(pdfScrollable!, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByPlaceholderText("Find in document"),
      ).not.toBeInTheDocument();
    });

    // 4. When neither pane has focus (focus on body), Cmd+F opens editor search.
    pdfScrollable!.blur();
    document.body.removeChild(externalButton);
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });

    expect(await screen.findByLabelText("Search in file")).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText("Find in document"),
    ).not.toBeInTheDocument();
  });

  it("opens editor search in Replace mode on Cmd/Ctrl+H and toggles via toolbar button", async () => {
    renderWithProviders(<LatexEditor />);

    // Open via toolbar button
    const toolbarButton = screen.getByRole("button", {
      name: /Find and replace/i,
    });
    expect(toolbarButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toolbarButton);
    expect(await screen.findByLabelText("Search in file")).toBeInTheDocument();
    expect(toolbarButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByLabelText("Replace with")).not.toBeInTheDocument();

    // Close via toolbar button
    fireEvent.click(toolbarButton);
    await waitFor(() => {
      expect(screen.queryByLabelText("Search in file")).not.toBeInTheDocument();
    });

    // Open in Replace mode via Ctrl+H
    fireEvent.keyDown(window, { key: "h", ctrlKey: true });
    expect(await screen.findByLabelText("Search in file")).toBeInTheDocument();
    expect(screen.getByLabelText("Replace with")).toBeInTheDocument();
  });

  it("supports Case-Sensitive, Whole-Word, Regex toggles and handles invalid regex safely", async () => {
    setupTexDocument("Foo foo foobar FOO");
    renderWithProviders(<LatexEditor />);

    fireEvent.keyDown(window, { key: "h", ctrlKey: true });

    const searchInput = await screen.findByLabelText("Search in file");
    const caseBtn = screen.getByRole("button", { name: "Match case" });
    const wholeWordBtn = screen.getByRole("button", {
      name: "Match whole word",
    });
    const regexBtn = screen.getByRole("button", {
      name: "Use regular expression",
    });
    const replaceBtn = screen.getByRole("button", { name: "Replace" });
    const replaceAllBtn = screen.getByRole("button", { name: "Replace all" });

    expect(caseBtn).toHaveAttribute("aria-pressed", "false");
    expect(wholeWordBtn).toHaveAttribute("aria-pressed", "false");
    expect(regexBtn).toHaveAttribute("aria-pressed", "false");

    // Default case-insensitive literal search matches all 4 occurrences of "foo"
    fireEvent.change(searchInput, { target: { value: "foo" } });
    expect(await screen.findByText("1 of 4")).toBeInTheDocument();

    // Toggle Match Case -> matches "foo" and "foobar" (2 matches)
    fireEvent.click(caseBtn);
    expect(caseBtn).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByText("1 of 2")).toBeInTheDocument();

    // Toggle Whole Word -> matches only exact "foo" (1 match)
    fireEvent.click(wholeWordBtn);
    expect(wholeWordBtn).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByText("1 of 1")).toBeInTheDocument();

    // Toggle Regex and enter invalid pattern -> shows alert, disables Replace buttons, does not throw
    fireEvent.click(wholeWordBtn);
    fireEvent.click(caseBtn);
    fireEvent.click(regexBtn);
    expect(regexBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(searchInput, { target: { value: "[unclosed" } });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(replaceBtn).toBeDisabled();
    expect(replaceAllBtn).toBeDisabled();

    // Valid regex replacement updates matches and replaces via Replace All
    fireEvent.change(searchInput, { target: { value: "\\bfoo\\b" } });
    const replaceInput = screen.getByLabelText("Replace with");
    fireEvent.change(replaceInput, { target: { value: "bar" } });
    expect(await screen.findByText(/^\d+ of 3$/)).toBeInTheDocument();
    expect(replaceAllBtn).not.toBeDisabled();

    fireEvent.click(replaceAllBtn);
    expect(await screen.findByText("No results")).toBeInTheDocument();
  });

  it("suppresses AI related-term expansion when useRegex is true", async () => {
    vi.useFakeTimers();
    try {
      render(
        <SearchPanel
          searchQuery="nomatch[0-9]+"
          onSearchQueryChange={vi.fn()}
          replaceQuery=""
          onReplaceQueryChange={vi.fn()}
          isReplaceOpen={false}
          onToggleReplace={vi.fn()}
          caseSensitive={false}
          onToggleCaseSensitive={vi.fn()}
          wholeWord={false}
          onToggleWholeWord={vi.fn()}
          useRegex
          onToggleUseRegex={vi.fn()}
          regexError={null}
          onClose={vi.fn()}
          onFindNext={vi.fn()}
          onFindPrevious={vi.fn()}
          onReplaceNext={vi.fn()}
          onReplaceAll={vi.fn()}
          matchCount={0}
          currentMatch={0}
        />,
      );

      await vi.advanceTimersByTimeAsync(1000);
      expect(expandSearchTerms).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("performs Replace All as a single undoable CodeMirror transaction", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const original = "foo bar foo baz foo";
    const view = new EditorView({
      state: EditorState.create({
        doc: original,
        extensions: [history(), search()],
      }),
      parent,
    });

    try {
      const query = new SearchQuery({
        search: "foo",
        replace: "qux",
        caseSensitive: true,
        wholeWord: true,
        regexp: false,
        literal: true,
      });
      expect(query.valid).toBe(true);

      view.dispatch({ effects: setSearchQueryEffect.of(query) });
      replaceAll(view);
      expect(view.state.doc.toString()).toBe("qux bar qux baz qux");

      // Single undo restores the entire document
      undo(view);
      expect(view.state.doc.toString()).toBe(original);
    } finally {
      view.destroy();
      document.body.removeChild(parent);
    }
  });
});
