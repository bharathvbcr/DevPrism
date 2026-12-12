import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Mock Tauri modules
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "variant_list" || cmd === "list_variants") return [];
    if (cmd === "career_list_runs") return [];
    if (cmd === "career_list_personas") return [];
    if (cmd === "history_list") {
      return [
        {
          id: "snap-1",
          timestamp: Date.now() - 60_000,
          message: "manual: checkpoint",
          labels: ["v1.0", "submitted"],
          changed_files: ["main.tex"],
        },
      ];
    }
    return null;
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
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

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(),
    renderPage: vi.fn(),
  })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getCachedDocument: vi.fn(() => null),
  getOrOpenDocument: vi.fn(async () => ({
    pageCount: 1,
    getPageSize: vi.fn(async () => ({ width: 612, height: 792 })),
    renderPage: vi.fn(),
    extractStructuredText: vi.fn(async () => null),
    search: vi.fn(async () => []),
  })),
}));

if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = class IntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
    root = null;
    rootMargin = "";
    thresholds = [];
  } as unknown as typeof IntersectionObserver;
}

import { ProblemsDock } from "@/components/workspace/problems-dock";
import { ProblemsPopover } from "@/components/workspace/editor/problems-panel";
import { EditorTabStrip } from "@/components/workspace/editor-tab-strip";
import { HistoryPanel } from "@/components/workspace/history-panel";
import { OutlinePanel } from "@/components/workspace/outline-panel";
import { VariantCard } from "@/components/workspace/resume-organizer/variant-card";
import { MasterVariantCard } from "@/components/workspace/resume-organizer/master-variant-card";
import { ResumeOrganizerPanel } from "@/components/workspace/resume-organizer/resume-organizer-panel";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { useDocumentStore, clearPdfBytesCache } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useHistoryStore } from "@/stores/history-store";
import { useResumeVariantsStore } from "@/stores/resume-variants-store";
import { useSettingsStore } from "@/stores/settings-store";
import { setTypstDiagnostics } from "@/lib/typst-diagnostics";
import type { VariantInfo } from "@/lib/tauri/variants";

function assertNoNestedButtons(container: HTMLElement) {
  const buttons = container.querySelectorAll('button, [role="button"]');
  for (const btn of buttons) {
    const nested = btn.querySelector('button, [role="button"]');
    expect(nested).toBeNull();
  }
}

describe("Workspace Components Accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    setTypstDiagnostics("main.typ", []);
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      autoCompile: true,
      pdfDarkMode: false,
      aiCompileAssist: false,
      agentBackend: "claude-code",
    });
    useDocumentStore.setState({
      projectRoot: "/mock/project",
      activeFileId: "main.typ",
      files: [
        {
          id: "main.typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/mock/project/main.typ",
          content: "= Introduction\n== Background\n= Methods\n",
          type: "typst",
          isDirty: false,
        },
      ],
      compileError: null,
      isCompiling: false,
      pdfRevision: 0,
      cursorPosition: 0,
    });
    useEditorTabsStore.setState({
      tabs: [],
      activeTabId: null,
      agentTabIds: [],
    });
    useResumeVariantsStore.setState({
      ownerRoot: "/mock/project",
      activeVariantId: null,
      variants: [],
      selectedVariant: null,
      loading: false,
      switching: false,
    });
  });

  describe("ProblemsDock", () => {
    it("exposes semantic diagnostic buttons, aria-pressed filter pills, and accessible clear/close labels", async () => {
      const user = userEvent.setup();
      const onToggle = vi.fn();
      setTypstDiagnostics("main.typ", [
        {
          severity: "error",
          message: "Undefined control sequence",
          file: "main.typ",
          line: 12,
          column: 4,
          hints: [],
        },
        {
          severity: "warning",
          message: "Overfull hbox",
          file: "main.typ",
          line: 20,
          column: 1,
          hints: [],
        },
      ]);

      const { container } = render(
        <ProblemsDock isOpen={true} onToggle={onToggle} />,
      );

      const allPill = screen.getByRole("button", { name: /^All$/i });
      const errorsPill = screen.getByRole("button", { name: /Errors \(1\)/i });
      const warningsPill = screen.getByRole("button", {
        name: /Warnings \(1\)/i,
      });

      expect(allPill).toHaveAttribute("aria-pressed", "true");
      expect(errorsPill).toHaveAttribute("aria-pressed", "false");
      expect(warningsPill).toHaveAttribute("aria-pressed", "false");

      await user.click(errorsPill);
      expect(allPill).toHaveAttribute("aria-pressed", "false");
      expect(errorsPill).toHaveAttribute("aria-pressed", "true");

      // Search clear button accessible name
      const searchInput = screen.getByPlaceholderText("Filter problems...");
      await user.type(searchInput, "Undefined");
      const clearBtn = screen.getByRole("button", { name: "Clear filter" });
      await user.click(clearBtn);
      expect(searchInput).toHaveValue("");

      // Close dock button accessible name
      const closeBtn = screen.getByRole("button", {
        name: "Close Problems Dock",
      });
      await user.click(closeBtn);
      expect(onToggle).toHaveBeenCalledOnce();

      // Diagnostic row is a native button with focus-visible ring
      const diagRow = screen.getByRole("button", {
        name: /Undefined control sequence/i,
      });
      expect(diagRow.tagName).toBe("BUTTON");
      expect(diagRow.className).toContain("focus-visible:ring-2");
      assertNoNestedButtons(container);
    });
  });

  describe("ProblemsPanel", () => {
    it("renders diagnostic navigation and action buttons as siblings without nested buttons", async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      const onFixWithChat = vi.fn();

      const { container } = render(
        <ProblemsPopover
          diagnostics={[
            {
              severity: "error",
              message: "Missing closing brace",
              line: 14,
              from: 100,
              to: 120,
            },
          ]}
          fileName="main.tex"
          onNavigate={onNavigate}
          onFixWithChat={onFixWithChat}
          aiFixAvailable={false}
          onFixSpanWithAi={vi.fn()}
        />,
      );

      // Open popover
      await user.click(screen.getByRole("button", { name: /1/i }));

      const navButton = await screen.findByRole("button", {
        name: /Missing closing brace/i,
      });
      expect(navButton.tagName).toBe("BUTTON");

      const multiLineBtn = screen.getByRole("button", {
        name: "Fix multi-line error with AI",
      });
      expect(multiLineBtn.tagName).toBe("BUTTON");

      const chatFixBtn = screen.getByRole("button", {
        name: /Fix with/i,
      });
      expect(chatFixBtn.tagName).toBe("BUTTON");

      assertNoNestedButtons(document.body);

      await user.click(navButton);
      expect(onNavigate).toHaveBeenCalledWith(100);
      expect(container).toBeTruthy();
    });
  });

  describe("EditorTabStrip", () => {
    it("supports roving tabIndex, arrow/Home/End navigation, Enter/Space activation, mounted dirty close button, and Open editors label", async () => {
      const user = userEvent.setup();
      useEditorTabsStore.setState({
        tabs: [
          {
            id: "tab-1",
            title: "main.tex",
            path: "main.tex",
            isDirty: true,
            isPinned: false,
          },
          {
            id: "tab-2",
            title: "intro.tex",
            path: "intro.tex",
            isDirty: false,
            isPinned: false,
          },
          {
            id: "tab-3",
            title: "refs.bib",
            path: "refs.bib",
            isDirty: false,
            isPinned: false,
          },
        ],
        activeTabId: "tab-1",
        agentTabIds: [],
      });

      render(<EditorTabStrip />);

      // role="tablist" is scoped to scrollable container and does NOT contain "Open editors"
      const tablist = screen.getByRole("tablist", { name: "Editor tabs" });
      const openEditorsBtn = screen.getByRole("button", {
        name: "Open editors",
      });
      expect(tablist.contains(openEditorsBtn)).toBe(false);

      const tabs = within(tablist).getAllByRole("tab");
      expect(tabs).toHaveLength(3);
      expect(tabs[0]).toHaveAttribute("tabindex", "0");
      expect(tabs[1]).toHaveAttribute("tabindex", "-1");
      expect(tabs[2]).toHaveAttribute("tabindex", "-1");
      expect(tabs[0]!.className).toContain("focus-visible:ring-2");

      // Dirty tab close button stays mounted as a sibling 24x24px target (never nested inside role="tab")
      const dirtyCloseBtn = screen.getByRole("button", {
        name: "Close main.tex",
      });
      expect(dirtyCloseBtn).toBeInTheDocument();
      expect(dirtyCloseBtn.className).toContain("focus-visible:opacity-100");
      expect(dirtyCloseBtn.className).toContain("size-6");
      expect(dirtyCloseBtn.className).toContain("min-h-6");
      expect(dirtyCloseBtn.className).toContain("min-w-6");

      for (const tabEl of tabs) {
        expect(tabEl.querySelector("button, a, input")).toBeNull();
      }
      expect(tabs[0]!.contains(dirtyCloseBtn)).toBe(false);

      // ArrowRight -> tab 2, End -> tab 3, Home -> tab 1, ArrowLeft -> wraps to tab 3
      tabs[0]!.focus();
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(tabs[1]);

      // Enter activates focused tab
      await user.keyboard("{Enter}");
      expect(useEditorTabsStore.getState().activeTabId).toBe("tab-2");

      await user.keyboard("{End}");
      expect(document.activeElement).toBe(tabs[2]);
      await user.keyboard(" ");
      expect(useEditorTabsStore.getState().activeTabId).toBe("tab-3");

      await user.keyboard("{Home}");
      expect(document.activeElement).toBe(tabs[0]);
      await user.keyboard("{ArrowLeft}");
      expect(document.activeElement).toBe(tabs[2]);

      // Clicking a non-dirty sibling close button closes that tab
      const closeIntroBtn = screen.getByRole("button", {
        name: "Close intro.tex",
      });
      expect(closeIntroBtn.className).toContain("size-6");
      await user.click(closeIntroBtn);
      expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
        "tab-1",
        "tab-3",
      ]);
    });
  });

  describe("HistoryPanel", () => {
    it("renders snapshot selection and label-remove controls as sibling buttons with focus-visible:opacity-100", async () => {
      useHistoryStore.setState({
        snapshots: [
          {
            id: "snap-1",
            timestamp: Date.now() - 60_000,
            message: "manual: checkpoint",
            labels: ["v1.0"],
            changed_files: ["main.tex"],
          },
        ],
        isLoading: false,
        selectedSnapshotId: null,
      });

      const { container } = render(<HistoryPanel />);

      const removeLabelBtn = await screen.findByRole("button", {
        name: "Remove label v1.0",
      });
      expect(removeLabelBtn.className).toContain("focus-visible:opacity-100");
      assertNoNestedButtons(container);
    });
  });

  describe("OutlinePanel", () => {
    it("separates collapse chevron button (with aria-expanded/aria-label) from row-select button", async () => {
      const user = userEvent.setup();
      const { container } = render(<OutlinePanel />);

      const collapseBtn = screen.getByRole("button", {
        name: "Collapse Introduction",
      });
      expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.getByRole("button", { name: /Background/i }),
      ).toBeInTheDocument();

      const introRowBtn = screen.getByRole("button", {
        name: /^Introduction\s*L\d+$/i,
      });
      expect(introRowBtn.className).toContain("focus-visible:ring-2");

      assertNoNestedButtons(container);

      await user.click(collapseBtn);
      expect(
        screen.getByRole("button", { name: "Expand Introduction" }),
      ).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByRole("button", { name: /Background/i }),
      ).not.toBeInTheDocument();
    });
  });

  describe("VariantCard, MasterVariantCard & ResumeOrganizerPanel", () => {
    const sampleVariant: VariantInfo = {
      id: "acme-swe",
      name: "Acme SWE",
      status: "draft",
      jd: "TypeScript and Rust",
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
      path: "/mock/project/.prism/variants/acme-swe",
      company: "Acme",
      role: "SWE",
      seniority: "senior",
      atsScore: 91,
    };

    it("uses semantic primary activation buttons as siblings to Switch, Tailor, and Actions menu", () => {
      const { container: variantContainer } = render(
        <VariantCard
          variant={sampleVariant}
          onEdit={vi.fn()}
          onBindJd={vi.fn()}
          onTailor={vi.fn()}
          onCompare={vi.fn()}
        />,
      );

      expect(
        screen.getByRole("button", { name: /^Acme SWE/i }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Switch" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Actions for Acme SWE" }),
      ).toBeInTheDocument();
      assertNoNestedButtons(variantContainer);

      const { container: masterContainer } = render(
        <MasterVariantCard onTailorClick={vi.fn()} />,
      );
      expect(
        screen.getByRole("button", { name: /Master Resume/i }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Tailor New/i }),
      ).toBeInTheDocument();
      assertNoNestedButtons(masterContainer);
    });

    it("exposes Refresh variants accessible label in ResumeOrganizerPanel", async () => {
      render(<ResumeOrganizerPanel />);
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Refresh variants" }),
        ).toBeInTheDocument();
      });
    });
  });

  describe("PdfViewer & PdfPreview", () => {
    it("exposes PDF document preview region and keyboard text-layer activation in PdfViewer", () => {
      const onTextClick = vi.fn();
      render(
        <PdfViewer
          data={new Uint8Array([0x25, 0x50, 0x44, 0x46])}
          scale={1}
          onTextClick={onTextClick}
        />,
      );

      const region = screen.getByRole("region", {
        name: "PDF document preview",
      });
      expect(region).toBeInTheDocument();

      // Inject a synthetic .mupdf-text-layer SVG <text> element and activate via keyboard
      const contentDiv = region.firstElementChild as HTMLElement;
      const textLayer = document.createElement("div");
      textLayer.className = "mupdf-text-layer";
      const textNode = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "text",
      );
      textNode.textContent = "Quantum Computing";
      textLayer.appendChild(textNode);
      contentDiv.appendChild(textLayer);

      fireEvent.keyDown(textNode, { key: "Enter" });
      expect(onTextClick).toHaveBeenCalledWith("Quantum Computing");
    });

    it("exposes aria-expanded and aria-label on stale compile error toggle in PdfPreview", () => {
      useSettingsStore.setState({ autoCompile: false });
      useDocumentStore
        .getState()
        .setPdfData(
          new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
          "main.typ",
        );
      useDocumentStore.setState({
        compileError: "Undefined control sequence \\foo",
      });

      render(<PdfPreview />);

      const toggleBtn = screen.getByRole("button", {
        name: "Expand error details",
      });
      expect(toggleBtn).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(toggleBtn);
      const collapseBtn = screen.getByRole("button", {
        name: "Collapse error details",
      });
      expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
    });
  });
});
