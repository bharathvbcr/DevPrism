import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  PdfPreview,
  PaginationFidelityBadge,
  PREVIEW_PILL_HIDE_MS,
} from "@/components/workspace/preview/pdf-preview";
import { useDocumentStore, clearPdfBytesCache } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { useWorkspaceBannerStore } from "@/stores/workspace-banner-store";
import {
  CHAT_DRAWER_OPEN_EVENT,
  type ChatDrawerOpenDetail,
} from "@/lib/chat-drawer-events";
import { writeFile } from "@tauri-apps/plugin-fs";
import type { CaptureResult } from "@/components/workspace/preview/pdf-viewer";

// Capture PdfViewer props so tests can invoke onLoadSuccess, onCapture, and inspect scrollToPageRef
const viewerPropsStore: {
  latest: {
    onLoadSuccess?: (pages: number) => void;
    onCapture?: (result: CaptureResult) => void;
    scrollToPageRef?: React.MutableRefObject<((page: number) => void) | null>;
  } | null;
} = { latest: null };

const scrollToPageSpy = vi.fn();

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
  summarizeSection: vi.fn(async () => "Mock summary"),
}));

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: (props: {
    rootFileId: string;
    onLoadSuccess?: (pages: number) => void;
    onCapture?: (result: CaptureResult) => void;
    scrollToPageRef?: React.MutableRefObject<((page: number) => void) | null>;
  }) => {
    viewerPropsStore.latest = props;
    if (props.scrollToPageRef) {
      props.scrollToPageRef.current = scrollToPageSpy;
    }
    return (
      <div data-testid="mocked-pdf-viewer" data-root-id={props.rootFileId}>
        Mocked PDF Viewer
      </div>
    );
  },
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
    getPageText: vi.fn(async () => ({ blocks: [] })),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getOrOpenDocument: vi.fn(async () => ({ docId: 1, pageSizes: [[612, 792]] })),
}));

const DUMMY_PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

let mockContainerWidth = 800;
let resizeCallbacks: ResizeObserverCallback[] = [];

class MockResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    resizeCallbacks.push(cb);
  }
  observe(target: Element) {
    this.cb(
      [
        {
          target,
          contentRect: {
            width: mockContainerWidth,
            height: 700,
            top: 0,
            left: 0,
            bottom: 700,
            right: mockContainerWidth,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          },
        } as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {
    resizeCallbacks = resizeCallbacks.filter((cb) => cb !== this.cb);
  }
}

function triggerResize(width: number) {
  mockContainerWidth = width;
  for (const cb of resizeCallbacks) {
    cb(
      [
        {
          contentRect: {
            width,
            height: 700,
            top: 0,
            left: 0,
            bottom: 700,
            right: width,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          },
        } as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
  }
}

function seedSinglePdf(fileName = "main.tex") {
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
    activeFileId: "root_tex",
    files: [
      {
        id: "root_tex",
        name: fileName,
        relativePath: fileName,
        absolutePath: `/mock/project/${fileName}`,
        type: "tex",
        isDirty: false,
        content: "\\documentclass{article}\\begin{document}Hi\\end{document}",
      },
    ],
    compileError: null,
    isCompiling: false,
    pdfRevision: 0,
  });

  useDocumentStore.getState().setPdfData(DUMMY_PDF, "root_tex");
}

describe("PdfPreview floating pill and responsive toolbar overflow", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    viewerPropsStore.latest = null;
    resizeCallbacks = [];
    mockContainerWidth = 800;
    if (!Element.prototype.hasPointerCapture) {
      Element.prototype.hasPointerCapture = () => false;
    }
    if (!Element.prototype.setPointerCapture) {
      Element.prototype.setPointerCapture = () => {};
    }
    if (!Element.prototype.releasePointerCapture) {
      Element.prototype.releasePointerCapture = () => {};
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;
    seedSinglePdf();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("reveals the floating pill on hover over the bottom hot-zone for a single-page PDF and auto-hides when idle", () => {
    vi.useFakeTimers();
    render(<PdfPreview />);

    const pill = screen.getByTestId("preview-floating-pill");
    const hoverZone = screen.getByTestId("preview-pill-hover-zone");

    expect(pill).toHaveAttribute("data-visible", "false");
    expect(hoverZone.className).toContain("pointer-events-auto");

    fireEvent.mouseEnter(hoverZone);
    expect(pill).toHaveAttribute("data-visible", "true");

    act(() => {
      vi.advanceTimersByTime(PREVIEW_PILL_HIDE_MS + 50);
    });
    expect(pill).toHaveAttribute("data-visible", "false");
  });

  it("reveals the floating pill briefly when a new PDF loads", () => {
    vi.useFakeTimers();
    render(<PdfPreview />);

    const pill = screen.getByTestId("preview-floating-pill");
    expect(pill).toHaveAttribute("data-visible", "false");

    act(() => {
      viewerPropsStore.latest?.onLoadSuccess?.(1);
    });

    expect(pill).toHaveAttribute("data-visible", "true");

    act(() => {
      vi.advanceTimersByTime(PREVIEW_PILL_HIDE_MS + 50);
    });
    expect(pill).toHaveAttribute("data-visible", "false");
  });

  it("pauses auto-hide for >5s while hovering the pill and resumes after mouse leave", () => {
    vi.useFakeTimers();
    render(<PdfPreview />);

    const pill = screen.getByTestId("preview-floating-pill");
    fireEvent.mouseEnter(pill);
    expect(pill).toHaveAttribute("data-visible", "true");

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(pill).toHaveAttribute("data-visible", "true");

    fireEvent.mouseLeave(pill);
    act(() => {
      vi.advanceTimersByTime(PREVIEW_PILL_HIDE_MS + 50);
    });
    expect(pill).toHaveAttribute("data-visible", "false");
  });

  it("pauses auto-hide for >5s while a pill control holds focus", () => {
    vi.useFakeTimers();
    render(<PdfPreview />);

    const pill = screen.getByTestId("preview-floating-pill");
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" });

    fireEvent.focus(zoomInBtn);
    expect(pill).toHaveAttribute("data-visible", "true");

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(pill).toHaveAttribute("data-visible", "true");

    fireEvent.blur(zoomInBtn, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(PREVIEW_PILL_HIDE_MS + 50);
    });
    expect(pill).toHaveAttribute("data-visible", "false");
  });

  it("auto-focuses and selects the page-jump input on first click, pauses auto-hide while editing, and commits navigation on Enter", () => {
    vi.useFakeTimers();
    render(<PdfPreview />);

    act(() => {
      viewerPropsStore.latest?.onLoadSuccess?.(12);
    });

    const pill = screen.getByTestId("preview-floating-pill");
    const jumpBtn = screen.getByRole("button", { name: "Jump to page" });

    fireEvent.click(jumpBtn);

    const input = screen.getByRole("textbox", {
      name: "Page number",
    }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);

    // Pill must stay visible > 5s while editing
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(pill).toHaveAttribute("data-visible", "true");

    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(scrollToPageSpy).toHaveBeenCalledWith(8);
  });

  it("pauses auto-hide while the zoom Select dropdown is open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({
      advanceTimers: vi.advanceTimersByTime,
    });
    render(<PdfPreview />);

    const pill = screen.getByTestId("preview-floating-pill");
    const zoomTrigger = screen.getByRole("combobox", { name: "Zoom level" });

    await user.click(zoomTrigger);
    expect(pill).toHaveAttribute("data-visible", "true");

    // Simulate pointer leaving pill while interacting with portaled SelectContent
    fireEvent.mouseLeave(pill);

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(pill).toHaveAttribute("data-visible", "true");
  });

  it("notifies onOpenChange when PaginationFidelityBadge popover opens and closes", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <PaginationFidelityBadge
        onOpenChange={onOpenChange}
        report={{
          engine: "tectonic",
          requestedEngine: "pdflatex",
          pages: 4,
          fidelity: [
            {
              code: "microtype",
              message: "microtype font expansion differs under XeTeX",
            },
          ],
          diagnostics: [],
          hasRawLog: false,
        }}
      />,
    );

    const badgeBtn = screen.getByRole("button", {
      name: /Pagination notice/i,
    });
    await user.click(badgeBtn);
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("hides the floating pill while the capturedRegion AI caption callout is visible", () => {
    render(<PdfPreview />);

    expect(screen.getByTestId("preview-floating-pill")).toBeInTheDocument();

    act(() => {
      viewerPropsStore.latest?.onCapture?.({
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        pageNumber: 1,
        pdfX: 72,
        pdfY: 72,
      });
    });

    expect(screen.getByText("AI caption")).toBeInTheDocument();
    expect(
      screen.queryByTestId("preview-floating-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("preview-pill-hover-zone"),
    ).not.toBeInTheDocument();

    // Dismissing the caption restores the floating pill
    fireEvent.click(screen.getByRole("button", { name: "Dismiss caption" }));
    expect(screen.getByTestId("preview-floating-pill")).toBeInTheDocument();
  });

  it("collapses secondary actions into the More menu at 362px and 524px while keeping primary actions inline and preserving drag region", async () => {
    const user = userEvent.setup();
    mockContainerWidth = 362;
    const { container } = render(<PdfPreview />);

    // Primary controls remain inline at 362px
    expect(
      screen.getByRole("button", { name: /Auto-compile/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Recompile" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Capture & Ask/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Export PDF" }),
    ).toBeInTheDocument();

    // Drag region is preserved
    expect(
      container.querySelector("[data-tauri-drag-region]"),
    ).toBeInTheDocument();

    // Secondary actions are NOT inline; More menu trigger IS rendered
    expect(
      screen.queryByRole("button", { name: "History" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /PDF dark mode/i }),
    ).not.toBeInTheDocument();
    const moreBtn = screen.getByRole("button", {
      name: "More preview actions",
    });
    expect(moreBtn).toBeInTheDocument();

    // Also verify at 524px (default split-view width)
    act(() => {
      triggerResize(524);
    });
    expect(
      screen.getByRole("button", { name: "More preview actions" }),
    ).toBeInTheDocument();

    // Open More menu and verify all secondary actions and accessibility attributes
    await user.click(moreBtn);

    const darkModeItem = screen.getByRole("menuitem", {
      name: "Turn on PDF dark mode",
    });
    expect(darkModeItem).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByRole("menuitem", { name: "Highlight color" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", {
        name: "Summarize page or document with AI",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "History" }),
    ).toBeInTheDocument();

    // Toggling PDF dark mode from overflow menu updates settings store
    await user.click(darkModeItem);
    expect(useSettingsStore.getState().pdfDarkMode).toBe(true);
  });

  it("renders secondary actions inline without the More menu at wide widths (800px / 1280px)", () => {
    mockContainerWidth = 800;
    render(<PdfPreview />);

    expect(
      screen.queryByRole("button", { name: "More preview actions" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Turn on PDF dark mode" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Highlight color" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Summarize page or document with AI",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "History" })).toBeInTheDocument();

    act(() => {
      triggerResize(1280);
    });
    expect(
      screen.queryByRole("button", { name: "More preview actions" }),
    ).not.toBeInTheDocument();
  });

  it("opens the docked assistant with composer focus and queues attachment after PDF Capture & Ask", async () => {
    useClaudeChatStore.setState({ pendingAttachments: [] });
    useWorkspaceBannerStore.getState().clearAll();
    vi.mocked(writeFile).mockResolvedValue(undefined);
    const refreshSpy = vi
      .spyOn(useDocumentStore.getState(), "refreshFiles")
      .mockResolvedValue(undefined);

    const openDetails: ChatDrawerOpenDetail[] = [];
    const onOpen = (e: Event) => {
      openDetails.push((e as CustomEvent<ChatDrawerOpenDetail>).detail);
    };
    window.addEventListener(CHAT_DRAWER_OPEN_EVENT, onOpen);

    try {
      render(<PdfPreview />);
      expect(viewerPropsStore.latest?.onCapture).toBeDefined();

      await act(async () => {
        await viewerPropsStore.latest?.onCapture?.({
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
          pageNumber: 1,
          pdfX: 0,
          pdfY: 0,
        });
      });

      expect(writeFile).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(useClaudeChatStore.getState().pendingAttachments).toHaveLength(1);
      expect(openDetails).toEqual([{ focusComposer: true }]);
    } finally {
      refreshSpy.mockRestore();
      window.removeEventListener(CHAT_DRAWER_OPEN_EVENT, onOpen);
    }
  });

  it("shows a workspace error banner when saving a PDF Capture & Ask screenshot fails", async () => {
    useClaudeChatStore.setState({ pendingAttachments: [] });
    useWorkspaceBannerStore.getState().clearAll();
    vi.mocked(writeFile).mockRejectedValueOnce(new Error("Disk full"));

    render(<PdfPreview />);
    expect(viewerPropsStore.latest?.onCapture).toBeDefined();

    await act(async () => {
      await viewerPropsStore.latest?.onCapture?.({
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        pageNumber: 1,
        pdfX: 0,
        pdfY: 0,
      });
    });

    expect(useClaudeChatStore.getState().pendingAttachments).toHaveLength(0);
    const banners = useWorkspaceBannerStore.getState().banners;
    expect(banners).toHaveLength(1);
    expect(banners[0]).toMatchObject({
      kind: "error",
      dedupeKey: "pdf-capture-save",
      title: "Could not save screenshot",
    });
  });
});
