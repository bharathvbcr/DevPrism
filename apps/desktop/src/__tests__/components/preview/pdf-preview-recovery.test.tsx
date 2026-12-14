import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { clearPdfBytesCache, useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useLogStore } from "@/lib/debug/log-store";

const mockRunCompile = vi.fn();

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

vi.mock("@/lib/compile-orchestrator", () => ({
  runCompile: (...args: unknown[]) => mockRunCompile(...args),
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

let viewerShouldCrash = false;
let capturedOnError: ((err: string) => void) | undefined;

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: ({
    rootFileId,
    onError,
  }: {
    rootFileId: string;
    onError?: (err: string) => void;
  }) => {
    capturedOnError = onError;
    if (viewerShouldCrash) {
      throw new Error("MuPDF WASM memory fault");
    }
    return (
      <div data-testid="mocked-pdf-viewer" data-root-id={rootFileId}>
        PDF Viewer OK
      </div>
    );
  },
}));

describe("PdfPreview recovery paths", () => {
  const dummyPdfBytes = new Uint8Array([
    0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    useLogStore.getState().clear();
    viewerShouldCrash = false;
    capturedOnError = undefined;
    mockRunCompile.mockResolvedValue(undefined);

    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: false,
      pdfDarkMode: false,
      aiCompileAssist: false,
      agentBackend: "claude-code",
    });

    useDocumentStore.setState({
      projectRoot: "/mock/project",
      activeFileId: "root_tex",
      files: [
        {
          id: "root_tex",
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
      pdfRevision: 1,
    });
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "root_tex");
  });

  it("resets the PdfViewer boundary and triggers recompile when Recompile is clicked", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    viewerShouldCrash = true;

    render(<PdfPreview />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.getByText(/PDF viewer ran into a problem/i),
    ).toBeInTheDocument();
    // Raw error message is hidden by default behind Technical details
    expect(
      screen.queryByText(/MuPDF WASM memory fault/),
    ).not.toBeInTheDocument();

    // Crash is logged through createLogger
    const logs = useLogStore.getState().getEntries();
    expect(
      logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.source === "pdf-preview" &&
          entry.message.includes("PDF viewer crashed"),
      ),
    ).toBe(true);

    // Resolve crash condition and click Recompile inside the fallback alert
    viewerShouldCrash = false;
    fireEvent.click(
      within(screen.getByRole("alert")).getByRole("button", {
        name: /Recompile/i,
      }),
    );

    expect(mockRunCompile).toHaveBeenCalledTimes(1);
    expect(mockRunCompile).toHaveBeenCalledWith(
      expect.objectContaining({ force: true, reason: "manual" }),
    );
    expect(screen.getByTestId("mocked-pdf-viewer")).toBeInTheDocument();

    consoleError.mockRestore();
  });

  it("automatically resets the PdfViewer boundary when pdfRevision increments", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    viewerShouldCrash = true;

    render(<PdfPreview />);
    expect(
      screen.getByText(/PDF viewer ran into a problem/i),
    ).toBeInTheDocument();

    // Subsequent compile updates pdfRevision
    viewerShouldCrash = false;
    act(() => {
      useDocumentStore.setState((s) => ({ pdfRevision: s.pdfRevision + 1 }));
    });

    expect(screen.getByTestId("mocked-pdf-viewer")).toBeInTheDocument();

    consoleError.mockRestore();
  });

  it("shows plain-language PDF Load Error with collapsible details, Retry compile, and Dismiss", () => {
    render(<PdfPreview />);
    expect(screen.getByTestId("mocked-pdf-viewer")).toBeInTheDocument();
    expect(capturedOnError).toBeDefined();

    // Trigger pdfError
    act(() => {
      capturedOnError?.("Invalid XRef stream at byte 4096");
    });

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("PDF Load Error")).toBeInTheDocument();
    expect(
      screen.queryByText(/Invalid XRef stream at byte 4096/),
    ).not.toBeInTheDocument();

    // Expand Technical details to inspect raw pdfError
    fireEvent.click(screen.getByRole("button", { name: /Technical details/i }));
    expect(screen.getByTestId("error-technical-details")).toHaveTextContent(
      "Invalid XRef stream at byte 4096",
    );

    // Clicking Dismiss clears pdfError and restores viewer
    fireEvent.click(screen.getByRole("button", { name: /Dismiss/i }));
    expect(screen.queryByText("PDF Load Error")).not.toBeInTheDocument();
    expect(screen.getByTestId("mocked-pdf-viewer")).toBeInTheDocument();

    // Trigger pdfError again and click Retry compile
    act(() => {
      capturedOnError?.("Corrupt trailer dictionary");
    });
    expect(screen.getByText("PDF Load Error")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry compile/i }));
    expect(screen.queryByText("PDF Load Error")).not.toBeInTheDocument();
    expect(mockRunCompile).toHaveBeenCalledWith(
      expect.objectContaining({ force: true, reason: "manual" }),
    );
  });
});
