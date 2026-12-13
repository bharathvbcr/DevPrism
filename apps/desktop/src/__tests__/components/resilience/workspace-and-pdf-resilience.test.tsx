import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  useDocumentStore,
  clearPdfBytesCache,
  getPdfBytes,
} from "@/stores/document-store";
import { useEditorViewModeStore } from "@/stores/editor-view-mode-store";
import { useResilienceStore } from "@/stores/resilience-store";
import { useSettingsStore } from "@/stores/settings-store";
import { usePreviewStore } from "@/stores/preview-store";
import { DebugPage } from "@/components/debug/debug-page";

let mockThrowRichEditor = false;
let mockThrowPdfViewer = false;
let mockTriggerPdfError: ((msg: string) => void) | null = null;
const mockRunCompile = vi.fn(async (..._args: unknown[]) => ({ ok: true }));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

vi.mock("@/lib/compile-orchestrator", () => ({
  runCompile: (...args: unknown[]) => mockRunCompile(...args),
}));

vi.mock("@/components/workspace/sidebar", () => ({
  Sidebar: ({ section }: { section: string }) => (
    <div data-testid="mock-sidebar" data-section={section}>
      Sidebar ({section})
    </div>
  ),
  SIDEBAR_SECTIONS: [{ id: "files", label: "Files", icon: () => null }],
  SIDEBAR_SECTION_STORAGE_KEY: "devprism.sidebar-section",
  isSidebarSection: (v: string) => v === "files",
  readStoredSidebarSection: () => "files",
}));

vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => <div data-testid="mock-source-editor">Source Editor</div>,
}));

vi.mock("@/components/workspace/editor/rich/rich-latex-editor", () => ({
  RichLatexEditor: () => {
    if (mockThrowRichEditor) {
      throw new Error("RichLatexEditor crash");
    }
    return <div data-testid="mock-rich-editor">Rich Editor</div>;
  },
}));

vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="mock-tab-strip">Tabs</div>,
}));

vi.mock("@/components/workspace/problems-dock", () => ({
  ProblemsDock: () => null,
}));

vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => <div data-testid="mock-preview">Artifact Preview</div>,
}));

vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: () => <div data-testid="mock-assistant">Assistant</div>,
}));

vi.mock("@/components/command-palette", () => ({
  CommandPalette: () => null,
  OPEN_SIDEBAR_SECTION_EVENT: "open-sidebar-section",
}));

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: ({
    rootFileId,
    onError,
  }: {
    rootFileId: string;
    onError?: (err: string) => void;
  }) => {
    mockTriggerPdfError = onError ?? null;
    if (mockThrowPdfViewer) {
      throw new Error("MuPDF render crash");
    }
    return (
      <div data-testid="mock-pdf-viewer" data-root-id={rootFileId}>
        PDF Viewer Ready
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

import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";

describe("Workspace pane isolation, PDF recovery, and Debug Panel incidents", () => {
  const dummyPdfBytes = new Uint8Array([
    0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
  ]);
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockThrowRichEditor = false;
    mockThrowPdfViewer = false;
    mockTriggerPdfError = null;
    mockRunCompile.mockClear();
    clearPdfBytesCache();
    useResilienceStore.getState().reset();
    useEditorViewModeStore.setState({ mode: "rich" });
    usePreviewStore.setState({ visible: true });
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: false,
      pdfDarkMode: false,
      aiCompileAssist: false,
      agentBackend: "claude-code",
    });
    useDocumentStore.setState({
      projectRoot: "/mock/project",
      initialized: true,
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
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("isolates an editor pane crash while keeping sidebar and preview alive, and switches to Source mode on crash loop", () => {
    mockThrowRichEditor = true;

    render(<WorkspaceLayout />);

    // Editor pane crashed and shows fallback
    expect(screen.getByText("Editor paused")).toBeInTheDocument();
    // Sibling panes remain alive
    expect(screen.getByTestId("mock-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("mock-preview")).toBeInTheDocument();
    // Incident recorded in resilience store
    expect(useResilienceStore.getState().incidents[0]?.surfaceId).toBe(
      "editor",
    );

    // Second crash triggers crash-loop safe-mode action
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const safeModeBtn = screen.getByRole("button", {
      name: "Switch to Source mode",
    });
    expect(safeModeBtn).toBeInTheDocument();

    // Selecting safe-mode switches editor to source mode and recovers
    fireEvent.click(safeModeBtn);
    expect(useEditorViewModeStore.getState().mode).toBe("source");
    expect(screen.getByTestId("mock-source-editor")).toBeInTheDocument();
  });

  it("resets PdfViewer crash on pdfRevision change and supports safe-mode cache eviction", async () => {
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");
    mockThrowPdfViewer = true;

    render(<PdfPreview />);

    expect(screen.getByText("PDF viewer crashed")).toBeInTheDocument();
    expect(useResilienceStore.getState().incidents[0]?.surfaceId).toBe(
      "pdf-viewer",
    );

    // Retry triggers second crash -> promotes safe-mode cache eviction
    const alert = screen.getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Recompile" }));
    const safeBtn = await within(screen.getByRole("alert")).findByRole(
      "button",
      {
        name: /Clear PDF cache & recompile/i,
      },
    );
    expect(safeBtn).toBeInTheDocument();

    // Activate safe-mode cache eviction: clears cached bytes and triggers fresh compile
    mockThrowPdfViewer = false;
    fireEvent.click(safeBtn);
    await waitFor(() => {
      expect(getPdfBytes("main_tex")).toBeUndefined();
      expect(mockRunCompile).toHaveBeenCalled();
    });

    // When a new PDF revision arrives, viewer renders cleanly
    act(() => {
      useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");
    });
    expect(await screen.findByTestId("mock-pdf-viewer")).toBeInTheDocument();
  });

  it("provides Retry compile, Dismiss, and collapsible Technical details on pdfError", async () => {
    useDocumentStore.getState().setPdfData(dummyPdfBytes, "main_tex");

    render(<PdfPreview />);
    expect(screen.getByTestId("mock-pdf-viewer")).toBeInTheDocument();

    act(() => {
      mockTriggerPdfError?.("MuPDF: invalid cross-reference table");
    });

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("PDF Load Error")).toBeInTheDocument();
    expect(
      screen.queryByText(/invalid cross-reference table/i),
    ).not.toBeInTheDocument();

    // Expand technical details
    fireEvent.click(screen.getByRole("button", { name: /Technical details/i }));
    expect(
      screen.getByText(/invalid cross-reference table/i),
    ).toBeInTheDocument();

    // Dismiss clears pdfError and returns to viewer
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("PDF Load Error")).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-pdf-viewer")).toBeInTheDocument();

    // Trigger again and click Retry compile
    act(() => {
      mockTriggerPdfError?.("MuPDF: corrupt stream");
    });
    fireEvent.click(screen.getByRole("button", { name: /Retry compile/i }));
    await waitFor(() => {
      expect(mockRunCompile).toHaveBeenCalled();
    });
  });

  it("surfaces recorded resilience incidents inside DebugPage", () => {
    useResilienceStore
      .getState()
      .recordCrash("sidebar", new Error("Sidebar crash 1"), { now: 1000 });
    useResilienceStore
      .getState()
      .recordCrash("sidebar", new Error("Sidebar crash 2"), { now: 2000 });

    render(<DebugPage />);

    const incidentsTab = screen.getByRole("button", { name: /incidents/i });
    fireEvent.click(incidentsTab);

    expect(screen.getByText(/Sidebar crash 2/)).toBeInTheDocument();
    expect(screen.getByText(/Crash loop \(2\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Clear/i }));
    expect(
      screen.getByText(/No resilience incidents recorded/i),
    ).toBeInTheDocument();
  });
});
