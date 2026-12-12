import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within, act } from "@testing-library/react";
import {
  PdfPreview,
  PaginationFidelityBadge,
} from "@/components/workspace/preview/pdf-preview";
import { useDocumentStore, clearPdfBytesCache } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import type { CaptureResult } from "@/components/workspace/preview/pdf-viewer";

// Mock Tauri modules
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  exists: vi.fn(async () => true),
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: vi.fn(() => true),
  explainCompileErrorsStream: vi.fn(),
  summarizeSection: vi.fn(async () => "Summary"),
}));

vi.mock("@/lib/latex-compiler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/latex-compiler")>();
  return {
    ...actual,
    detectTexlive: vi.fn(async () => ({
      available: false,
      version: null,
      year: null,
      installs: [],
    })),
  };
});

// Capture PdfViewer props so tests can simulate PDF load, page jumps, and region capture
const mockScrollToPage = vi.fn();
let latestViewerProps: {
  onLoadSuccess?: (pages: number) => void;
  onCapture?: (result: CaptureResult) => void;
  scrollToPageRef?: React.RefObject<((page: number) => void) | null>;
} = {};

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: (props: {
    rootFileId: string;
    onLoadSuccess?: (pages: number) => void;
    onCapture?: (result: CaptureResult) => void;
    scrollToPageRef?: React.RefObject<((page: number) => void) | null>;
  }) => {
    latestViewerProps = props;
    if (props.scrollToPageRef) {
      props.scrollToPageRef.current = mockScrollToPage;
    }
    return (
      <div
        data-testid="mocked-pdf-viewer-canvas"
        data-root-id={props.rootFileId}
      >
        Mocked PDF Canvas
      </div>
    );
  },
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getOrOpenDocument: vi.fn(),
}));

describe("PdfPreview docked footer and consolidated top toolbar", () => {
  const dummyPdfBytes = new Uint8Array([
    0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    latestViewerProps = {};
    clearPdfBytesCache();

    useSettingsStore.setState({
      compilerBackend: "tectonic",
      texEngine: "pdflatex",
      autoCompile: true,
      pdfDarkMode: false,
      aiCompileAssist: false,
      aiSummarize: true,
      aiVisionCaption: true,
      agentBackend: "claude-code",
    });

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
          isDirty: false,
          content: "\\documentclass{article}\\begin{document}Hi\\end{document}",
        },
      ],
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
      initialized: true,
    });

    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");
  });

  it("renders a docked h-9 footer with page count and zoom controls immediately visible on single-page and multi-page PDFs", () => {
    render(<PdfPreview />);

    // Single-page PDF load
    act(() => {
      latestViewerProps.onLoadSuccess?.(1);
    });

    const footer = screen.getByTestId("pdf-preview-footer");
    expect(footer).toBeInTheDocument();
    expect(footer.className).toContain("h-9");
    expect(footer.className).not.toContain("opacity-0");
    expect(footer.className).not.toContain("pointer-events-none");

    expect(
      within(footer).getByRole("button", { name: "Jump to page" }),
    ).toHaveTextContent("1");
    expect(
      within(footer).getByText("1", { selector: "span" }),
    ).toBeInTheDocument();
    expect(
      within(footer).getByRole("button", { name: "Previous page" }),
    ).toBeDisabled();
    expect(
      within(footer).getByRole("button", { name: "Next page" }),
    ).toBeDisabled();
    expect(
      within(footer).getByRole("combobox", { name: "Zoom level" }),
    ).toHaveTextContent("100%");
    expect(
      within(footer).getByRole("button", { name: "Zoom out" }),
    ).toBeInTheDocument();
    expect(
      within(footer).getByRole("button", { name: "Zoom in" }),
    ).toBeInTheDocument();

    // Multi-page PDF load
    act(() => {
      latestViewerProps.onLoadSuccess?.(12);
    });
    expect(within(footer).getByText("12")).toBeInTheDocument();
    expect(
      within(footer).getByRole("button", { name: "Next page" }),
    ).toBeEnabled();
  });

  it("renders PaginationFidelityBadge when fidelity notes are present", () => {
    render(
      <PaginationFidelityBadge
        report={{
          engine: "tectonic",
          requestedEngine: "pdflatex",
          pages: 2,
          fidelity: [
            {
              code: "microtype-expansion",
              message: "microtype font expansion differs on XeTeX",
            },
          ],
        }}
      />,
    );

    const badge = screen.getByRole("button", { name: /pagination notice/i });
    expect(badge).toBeInTheDocument();
  });

  it("focuses and selects the page-jump input on first click and supports Enter to jump and Escape to cancel", () => {
    render(<PdfPreview />);
    act(() => {
      latestViewerProps.onLoadSuccess?.(15);
    });

    const footer = screen.getByTestId("pdf-preview-footer");
    const pageButton = within(footer).getByRole("button", {
      name: "Jump to page",
    });

    // Click to enter edit mode
    fireEvent.click(pageButton);

    const input = within(footer).getByRole("textbox", {
      name: "Page number",
    }) as HTMLInputElement;
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);

    // Enter jumps to page 12
    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockScrollToPage).toHaveBeenCalledWith(12);
    expect(
      within(footer).queryByRole("textbox", { name: "Page number" }),
    ).not.toBeInTheDocument();

    // Re-open edit mode and press Escape to cancel without jumping
    mockScrollToPage.mockClear();
    fireEvent.click(
      within(footer).getByRole("button", { name: "Jump to page" }),
    );
    const input2 = within(footer).getByRole("textbox", {
      name: "Page number",
    }) as HTMLInputElement;
    expect(input2).toHaveFocus();
    fireEvent.change(input2, { target: { value: "9" } });
    fireEvent.keyDown(input2, { key: "Escape" });

    expect(mockScrollToPage).not.toHaveBeenCalled();
    expect(
      within(footer).queryByRole("textbox", { name: "Page number" }),
    ).not.toBeInTheDocument();
  });

  it("anchors captureMode banner and capturedRegion AI caption callout inside the viewport wrapper above the docked footer", () => {
    render(<PdfPreview />);
    act(() => {
      latestViewerProps.onLoadSuccess?.(3);
    });

    const viewport = screen.getByTestId("pdf-preview-viewport");
    const footer = screen.getByTestId("pdf-preview-footer");

    // Activate Capture & Ask mode
    fireEvent.click(screen.getByRole("button", { name: /capture & ask/i }));
    const captureBanner = screen.getByTestId("capture-mode-banner");
    expect(viewport).toContainElement(captureBanner);
    expect(footer).not.toContainElement(captureBanner);
    // Footer remains visible during captureMode
    expect(footer).toBeInTheDocument();

    // Simulate region capture -> shows AI caption callout inside viewport above footer
    act(() => {
      latestViewerProps.onCapture?.({
        dataUrl: "data:image/png;base64,abc",
        pageNumber: 2,
        pdfX: 100,
        pdfY: 200,
      });
    });

    const captionCallout = screen.getByTestId("captured-region-callout");
    expect(viewport).toContainElement(captionCallout);
    expect(footer).not.toContainElement(captionCallout);
    expect(within(captionCallout).getByText(/page 2/i)).toBeInTheDocument();
  });

  it("consolidates compiler engine and auto-compile toggle into the Build settings popover with status indicator", () => {
    render(<PdfPreview />);

    const buildSettingsBtn = screen.getByRole("button", {
      name: "Build settings",
    });
    expect(buildSettingsBtn).toHaveAttribute(
      "title",
      expect.stringContaining("Tectonic"),
    );
    expect(buildSettingsBtn).toHaveAttribute(
      "title",
      expect.stringContaining("Auto-compile on"),
    );

    const indicator = screen.getByTestId("build-settings-auto-indicator");
    expect(indicator.className).toContain("bg-primary");

    // Open popover
    fireEvent.click(buildSettingsBtn);
    const popover = screen.getByTestId("build-settings-popover");
    expect(popover).toBeInTheDocument();

    // Compiler selector is reachable inside Build settings popover
    expect(
      within(popover).getByRole("combobox", { name: "Compiler engine" }),
    ).toBeInTheDocument();

    // Auto-compile toggle works and updates indicator
    const autoToggle = within(popover).getByRole("button", {
      name: /auto-compile on/i,
    });
    expect(autoToggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(autoToggle);

    expect(useSettingsStore.getState().autoCompile).toBe(false);
    expect(
      screen.getByTestId("build-settings-auto-indicator").className,
    ).toContain("bg-muted-foreground/40");
  });

  it("renders a non-clipping top toolbar without horizontal scroll and preserves target, Recompile, Capture & Ask, Export PDF, Summarize, History, and drag region", () => {
    render(<PdfPreview />);

    const toolbar = screen.getByTestId("pdf-preview-toolbar");
    // No silent horizontal overflow clipping
    expect(toolbar.innerHTML).not.toContain("overflow-x-auto");
    expect(toolbar.innerHTML).not.toContain("scrollbar-none");

    // Preserve window drag region
    expect(
      toolbar.querySelector("[data-tauri-drag-region]"),
    ).toBeInTheDocument();

    // Target with max-w truncation
    expect(within(toolbar).getByText("main.tex")).toBeInTheDocument();
    const targetWrapper = within(toolbar).getByTitle(
      "Compile / preview target",
    );
    expect(targetWrapper.className).toContain("max-w-");

    // All required inline actions present
    expect(
      within(toolbar).getByRole("button", { name: "Build settings" }),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByRole("button", { name: "Recompile" }),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByRole("button", { name: /capture & ask/i }),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByRole("button", { name: "Export PDF" }),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByRole("button", {
        name: /summarize page or document with ai/i,
      }),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByRole("button", { name: "History" }),
    ).toBeInTheDocument();

    // Fallback dropdown exists strictly for very narrow panes (< 340px)
    const moreBtn = within(toolbar).getByRole("button", {
      name: "More preview actions",
    });
    expect(moreBtn.className).toContain("@[340px]/pv:hidden");
  });
});
