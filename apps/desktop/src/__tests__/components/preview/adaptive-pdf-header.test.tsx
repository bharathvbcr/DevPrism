import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, within, act } from "@testing-library/react";
import { useEffect } from "react";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { useDocumentStore, clearPdfBytesCache } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

const mockScrollToPage = vi.fn();
const receivedPdfViewerProps: Record<string, unknown>[] = [];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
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
  summarizeSection: vi.fn(),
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

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: (props: {
    rootFileId: string;
    onLoadSuccess?: (pages: number) => void;
    scrollToPageRef?: React.RefObject<((page: number) => void) | null>;
    onViewerActivity?: () => void;
  }) => {
    receivedPdfViewerProps.push(props);
    useEffect(() => {
      props.onLoadSuccess?.(5);
      if (props.scrollToPageRef) {
        props.scrollToPageRef.current = mockScrollToPage;
      }
    }, [props.onLoadSuccess, props.scrollToPageRef]);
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

describe("Adaptive two-row PDF header", () => {
  const dummyPdfBytes = new Uint8Array([
    0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    receivedPdfViewerProps.length = 0;
    clearPdfBytesCache();

    useSettingsStore.setState({
      compilerBackend: "tectonic",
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
      isSaving: false,
      pdfRevision: 0,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders unified two-row header with build controls in Row 1 and reading/document controls in Row 2", () => {
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");

    const { container } = render(<PdfPreview />);

    const previewRoot = container.firstElementChild as HTMLElement;
    expect(previewRoot.className).toContain("@container/pv");

    const header = screen.getByTestId("pdf-preview-header");
    expect(header.className).toContain("flex-col");
    expect(header.className).toContain("@[56rem]/pv:flex-row");

    // Row 1: build controls + drag region
    const buildRow = screen.getByTestId("pdf-preview-build-row");
    expect(buildRow.className).toContain(
      "h-[calc(var(--workspace-topbar-height)+var(--titlebar-height))]",
    );
    expect(
      within(buildRow).getByRole("button", { name: /auto-compile/i }),
    ).toBeInTheDocument();
    expect(
      within(buildRow).getByRole("button", { name: "Recompile" }),
    ).toBeInTheDocument();
    expect(
      within(buildRow).getByRole("button", { name: "History" }),
    ).toBeInTheDocument();
    expect(
      buildRow.querySelector("[data-tauri-drag-region]"),
    ).toBeInTheDocument();

    // Row 2: navigation, zoom, and document actions
    const readingRow = screen.getByTestId("pdf-preview-reading-row");
    expect(readingRow.className).toContain("h-9");
    expect(
      within(readingRow).getByRole("button", { name: "Previous page" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: "Jump to page" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: "Next page" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: "Zoom out" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("combobox", { name: "Zoom level" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: "Zoom in" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: /PDF dark mode/i }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: "Highlight color" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: /Capture & Ask/i }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", { name: "Export PDF" }),
    ).toBeInTheDocument();
    expect(
      within(readingRow).getByRole("button", {
        name: /Summarize page or document/i,
      }),
    ).toBeInTheDocument();
  });

  it("focuses and selects the page-jump input on first click and navigates on Enter", () => {
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");

    render(<PdfPreview />);

    const jumpBtn = screen.getByRole("button", { name: "Jump to page" });
    fireEvent.click(jumpBtn);

    const input = screen.getByRole("textbox", {
      name: "Page number",
    }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);

    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mockScrollToPage).toHaveBeenCalledWith(3);
    expect(
      screen.queryByRole("textbox", { name: "Page number" }),
    ).not.toBeInTheDocument();
  });

  it("cancels page-jump editing on Escape without navigating", () => {
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");

    render(<PdfPreview />);

    fireEvent.click(screen.getByRole("button", { name: "Jump to page" }));
    const input = screen.getByRole("textbox", { name: "Page number" });
    fireEvent.change(input, { target: { value: "4" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(mockScrollToPage).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Jump to page" }),
    ).toHaveTextContent("1");
  });

  it("has no floating bottom pill, no onViewerActivity prop, and no auto-hide timer", () => {
    vi.useFakeTimers();
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");

    const { container } = render(<PdfPreview />);

    // PdfViewer must not receive onViewerActivity
    expect(receivedPdfViewerProps.length).toBeGreaterThan(0);
    for (const props of receivedPdfViewerProps) {
      expect(props).not.toHaveProperty("onViewerActivity");
    }

    // No floating bottom pill overlay
    expect(container.querySelector(".bottom-6")).not.toBeInTheDocument();

    // Zoom controls remain visible and interactive after > 2000ms
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" });
    fireEvent.click(zoomInBtn);

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    const readingRow = screen.getByTestId("pdf-preview-reading-row");
    expect(readingRow).toBeVisible();
    expect(readingRow.className).not.toContain("opacity-0");
    expect(readingRow.className).not.toContain("pointer-events-none");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Jump to page" })).toBeVisible();
  });

  it("keeps bottom edge reserved for captureMode banner without hiding Row 2 controls", () => {
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");

    render(<PdfPreview />);

    fireEvent.click(screen.getByRole("button", { name: /Capture & Ask/i }));

    expect(screen.getByText("Drag to select a region")).toBeInTheDocument();
    expect(screen.getByTestId("pdf-preview-reading-row")).toBeInTheDocument();
  });
});
