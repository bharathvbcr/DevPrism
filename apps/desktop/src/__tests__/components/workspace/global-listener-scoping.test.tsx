import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { LatexEditor } from "@/components/workspace/editor/latex-editor";
import { Sidebar } from "@/components/workspace/sidebar";
import { EditorTabStrip } from "@/components/workspace/editor-tab-strip";
import { TooltipProvider } from "@/components/ui/tooltip";
import { App } from "@/App";
import { useDocumentStore } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { useCareerStore } from "@/stores/career-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { isTauri } from "@/lib/runtime/is-tauri";
import { LOCAL_FIND_SHORTCUTS_ATTR } from "@/lib/dom-event-scope";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (
      cmd === "detect_editors" ||
      cmd === "list_default_projects" ||
      cmd === "list_claude_sessions"
    ) {
      return [];
    }
    return undefined;
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: vi.fn(() => Promise.resolve()),
    setTheme: vi.fn(() => Promise.resolve()),
  }),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({
  open: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getCachedDocument: vi.fn(() => undefined),
  getOrOpenDocument: vi.fn(() =>
    Promise.resolve({
      docId: 1,
      numPages: 1,
      pageSizes: [{ width: 612, height: 792 }],
    }),
  ),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
    getStructuredText: vi.fn(() => Promise.resolve({ blocks: [] })),
    getPageLinks: vi.fn(() => Promise.resolve([])),
  })),
}));

describe("Global listener scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.getSelection()?.removeAllRanges();

    if (typeof globalThis.IntersectionObserver === "undefined") {
      class MockIntersectionObserver {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
      vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    }

    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: false,
      pdfDarkMode: false,
      aiCompileAssist: false,
      nativeAgentEnabled: false,
    });

    useDocumentStore.setState({
      projectRoot: "/mock/project",
      initialized: true,
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/project/main.tex",
          type: "tex",
          isDirty: false,
          content:
            "\\documentclass{article}\n\\begin{document}Hello\\end{document}",
        },
        {
          id: "notes.tex",
          name: "notes.tex",
          relativePath: "notes.tex",
          absolutePath: "/mock/project/notes.tex",
          type: "tex",
          isDirty: false,
          content: "Some notes",
        },
      ],
      folders: [],
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
    });
  });

  describe("PdfViewer and LatexEditor Cmd/Ctrl+F and Escape scoping", () => {
    it("opens editor search (not PDF search) when Cmd/Ctrl+F is pressed with focus in the editor", async () => {
      const dummyPdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

      const { container } = render(
        <TooltipProvider>
          <div className="flex h-full w-full">
            <div data-testid="editor-pane">
              <LatexEditor />
            </div>
            <div data-testid="pdf-pane">
              <PdfViewer data={dummyPdfBytes} scale={1} isActive={true} />
            </div>
          </div>
        </TooltipProvider>,
      );

      // Wait for CodeMirror to mount inside LatexEditor
      await waitFor(() => {
        expect(container.querySelector(".cm-content")).toBeTruthy();
      });

      const cmContent = container.querySelector(".cm-content") as HTMLElement;
      cmContent.focus();

      fireEvent.keyDown(cmContent, { key: "f", metaKey: true, bubbles: true });

      // Editor search panel opens
      expect(
        await screen.findByLabelText("Search in file"),
      ).toBeInTheDocument();
      // PDF search bar stays closed
      expect(
        screen.queryByPlaceholderText("Find in document"),
      ).not.toBeInTheDocument();
    });

    it("opens and focuses PDF search (not editor search) when clicking the PDF scroll container and pressing Cmd/Ctrl+F, and closes on Escape", async () => {
      const dummyPdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

      const { container } = render(
        <TooltipProvider>
          <div className="flex h-full w-full">
            <div data-testid="editor-pane">
              <LatexEditor />
            </div>
            <div data-testid="pdf-pane">
              <PdfViewer data={dummyPdfBytes} scale={1} isActive={true} />
            </div>
          </div>
        </TooltipProvider>,
      );

      const pdfRoot = container.querySelector(
        `[${LOCAL_FIND_SHORTCUTS_ATTR}]`,
      ) as HTMLElement;
      expect(pdfRoot).toBeTruthy();

      const pdfScrollContainer = pdfRoot.querySelector(
        "[data-local-zoom-shortcuts]",
      ) as HTMLElement;
      expect(pdfScrollContainer).toBeTruthy();

      // Clicking the PDF scroll container focuses it
      fireEvent.mouseDown(pdfScrollContainer);
      expect(document.activeElement).toBe(pdfScrollContainer);

      fireEvent.keyDown(pdfScrollContainer, {
        key: "f",
        ctrlKey: true,
        bubbles: true,
      });

      const pdfSearchInput =
        await screen.findByPlaceholderText("Find in document");
      expect(pdfSearchInput).toBeInTheDocument();
      await waitFor(() => {
        expect(document.activeElement).toBe(pdfSearchInput);
      });

      // Editor search panel must NOT have opened
      expect(screen.queryByLabelText("Search in file")).not.toBeInTheDocument();

      // Pressing Escape inside PDF search bar closes only PDF search
      fireEvent.keyDown(pdfSearchInput, {
        key: "Escape",
        bubbles: true,
      });

      await waitFor(() => {
        expect(
          screen.queryByPlaceholderText("Find in document"),
        ).not.toBeInTheDocument();
      });
    });
  });

  describe("Sidebar Delete/Backspace scoping", () => {
    it("ignores Delete/Backspace when focus is outside data-sidebar-files, and opens delete confirmation when focused on a file row inside data-sidebar-files", async () => {
      const { container } = render(
        <div>
          <button type="button" data-testid="outside-toolbar-button">
            Toolbar
          </button>
          <Sidebar />
        </div>,
      );

      const toolbarButton = screen.getByTestId("outside-toolbar-button");
      toolbarButton.focus();
      expect(document.activeElement).toBe(toolbarButton);

      // Press Delete and Backspace outside sidebar — no confirmation dialog
      fireEvent.keyDown(toolbarButton, { key: "Delete", bubbles: true });
      fireEvent.keyDown(toolbarButton, { key: "Backspace", bubbles: true });

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      // Focus a file row inside data-sidebar-files
      const fileRow = container.querySelector(
        '[data-sidebar-files] button[data-tree-path="main.tex"]',
      ) as HTMLElement;
      expect(fileRow).toBeTruthy();
      fileRow.focus();
      expect(document.activeElement).toBe(fileRow);

      fireEvent.keyDown(fileRow, { key: "Delete", bubbles: true });

      const dialog = await screen.findByRole("dialog");
      expect(dialog).toBeInTheDocument();
      expect(dialog).toHaveTextContent(/main\.tex/i);
    });

    it("does not trigger file deletion when pressing Backspace inside an inline input inside data-sidebar-files", async () => {
      const { container } = render(<Sidebar />);

      const filesPanel = container.querySelector(
        "[data-sidebar-files]",
      ) as HTMLElement;
      expect(filesPanel).toBeTruthy();

      // Simulate an inline rename input inside data-sidebar-files
      const inlineRenameInput = document.createElement("input");
      inlineRenameInput.value = "main.tex";
      filesPanel.appendChild(inlineRenameInput);
      inlineRenameInput.focus();
      expect(document.activeElement).toBe(inlineRenameInput);

      fireEvent.keyDown(inlineRenameInput, { key: "Backspace", bubbles: true });
      fireEvent.keyDown(inlineRenameInput, { key: "Delete", bubbles: true });

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  describe("App contextmenu scoping", () => {
    beforeEach(() => {
      vi.mocked(isTauri).mockReturnValue(true);
      useSetupFlowStore.setState({
        onboardingComplete: true,
        onboardingDeferred: true,
      });
      useClaudeSetupStore.setState({ status: "ready" });
      useUvSetupStore.setState({ status: "ready" });
      useSpacesStore.setState({ pendingPickerSection: null });
      useDocumentStore.setState({ projectRoot: null, initialized: true });
      useCareerStore.setState({ careerOpen: false });
    });

    it("allows native contextmenu on editable elements and selected text, while suppressing it on blank non-editable chrome", async () => {
      render(
        <div>
          <App />
          <div data-testid="blank-chrome">App Chrome</div>
          <input data-testid="text-input" defaultValue="hello" />
          <textarea data-testid="text-area" defaultValue="world" />
          <div
            data-testid="editable-div"
            contentEditable
            suppressContentEditableWarning
          >
            editable
          </div>
          <div className="cm-editor">
            <div className="cm-content" data-testid="cm-target">
              \section{"{"}Test{"}"}
            </div>
          </div>
          <p data-testid="selectable-text">Selectable paragraph text</p>
        </div>,
      );

      const dispatchContextMenu = (target: Element) => {
        const event = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
        });
        act(() => {
          target.dispatchEvent(event);
        });
        return event.defaultPrevented;
      };

      // Blank non-editable chrome suppresses native menu
      expect(dispatchContextMenu(screen.getByTestId("blank-chrome"))).toBe(
        true,
      );

      // Editable targets allow native menu
      expect(dispatchContextMenu(screen.getByTestId("text-input"))).toBe(false);
      expect(dispatchContextMenu(screen.getByTestId("text-area"))).toBe(false);
      expect(dispatchContextMenu(screen.getByTestId("editable-div"))).toBe(
        false,
      );
      expect(dispatchContextMenu(screen.getByTestId("cm-target"))).toBe(false);

      // Non-empty text selection allows native menu
      const selectable = screen.getByTestId("selectable-text");
      const range = document.createRange();
      range.selectNodeContents(selectable);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);

      expect(dispatchContextMenu(selectable)).toBe(false);
      selection?.removeAllRanges();
    });

    it("keeps Radix ContextMenu triggers (e.g. editor tabs) working without allowing a duplicate native menu", async () => {
      useEditorTabsStore.setState({
        tabs: [
          {
            id: "main.tex",
            path: "main.tex",
            title: "main.tex",
            isDirty: false,
            isPinned: false,
          },
          {
            id: "notes.tex",
            path: "notes.tex",
            title: "notes.tex",
            isDirty: false,
            isPinned: false,
          },
        ],
        activeTabId: "main.tex",
      });

      const { container } = render(
        <div>
          <App />
          <EditorTabStrip />
        </div>,
      );

      const tab = container.querySelector(
        '[data-tab-id="main.tex"]',
      ) as HTMLElement;
      expect(tab).toBeTruthy();
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        tab.dispatchEvent(event);
      });

      // Radix ContextMenuTrigger prevents the native menu and opens custom menu items
      expect(event.defaultPrevented).toBe(true);
      expect(await screen.findByText("Close Others")).toBeInTheDocument();
    });
  });
});
