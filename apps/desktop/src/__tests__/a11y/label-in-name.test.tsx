import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { Button } from "@/components/ui/button";
import { KbdHint } from "@/components/ui/kbd-hint";
import { OllamaSetupHints } from "@/components/ollama-setup-hints";
import { OllamaEmbedSetupHints } from "@/components/ollama-embed-setup-hints";
import { Sidebar } from "@/components/workspace/sidebar";
import { PdfPreview } from "@/components/workspace/preview/pdf-preview";
import { ProposedChangesPanel } from "@/components/claude-chat/proposed-changes-panel";
import { VersionCompare } from "@/components/workspace/version-compare";
import { VersionSwitcher } from "@/components/workspace/version-switcher";
import { ChatFollowUpSuggestions } from "@/components/claude-chat/chat-follow-up-suggestions";
import { ResumeBulletControls } from "@/components/workspace/editor/resume-bullet-controls";

import { clearPdfBytesCache, useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useVariantsStore } from "@/stores/variants-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { spaceFeatureConfig } from "@/lib/space-features";
import { FALLBACK_EMBED_MODEL, RECOMMENDED_OLLAMA_MODELS } from "@/lib/ollama";
import type { VariantFileDiff, VariantInfo } from "@/lib/tauri/variants";

const mockDiffVariant =
  vi.fn<(ownerRoot: string, variantId: string) => Promise<VariantFileDiff[]>>();
const mockFetchChatFollowUps = vi.fn();

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("1.4.0"),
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

vi.mock("@/components/workspace/preview/pdf-viewer", () => ({
  PdfViewer: ({ rootFileId }: { rootFileId: string }) => (
    <div data-testid="mocked-pdf-viewer-canvas" data-root-id={rootFileId}>
      Mocked PDF Canvas
    </div>
  ),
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

vi.mock("@/lib/tauri/variants", async () => {
  const actual = await vi.importActual<typeof import("@/lib/tauri/variants")>(
    "@/lib/tauri/variants",
  );
  return {
    ...actual,
    diffVariant: (...args: [string, string]) => mockDiffVariant(...args),
  };
});

vi.mock("@/lib/ai-assist", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/ai-assist")>("@/lib/ai-assist");
  return {
    ...actual,
    canUseAiAssist: () => true,
    fetchChatFollowUps: (...args: unknown[]) => mockFetchChatFollowUps(...args),
  };
});

/**
 * Normalize text for WCAG 2.2 SC 2.5.3 Label in Name comparison:
 * lowercase, collapse whitespace, and ignore punctuation/symbols.
 */
function normalizeLabelText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function collectText(
  node: Node,
  options: { excludeSrOnly: boolean },
): string[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const value = node.textContent?.trim();
    return value ? [value] : [];
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return [];
  }
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === "svg" || tag === "style" || tag === "script") {
    return [];
  }
  if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) {
    return [];
  }
  if (options.excludeSrOnly && el.classList.contains("sr-only")) {
    return [];
  }
  const parts: string[] = [];
  for (const child of Array.from(el.childNodes)) {
    parts.push(...collectText(child, options));
  }
  return parts;
}

function getVisibleButtonText(el: Element): string {
  return collectText(el, { excludeSrOnly: true })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function getAccessibleName(el: Element): string {
  const doc = el.ownerDocument;
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const labelText = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (labelText) return labelText;
  }

  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) {
    return ariaLabel.replace(/\s+/g, " ");
  }

  return collectText(el, { excludeSrOnly: false })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function getAccessibleDescription(el: Element): string {
  const doc = el.ownerDocument;
  const describedBy = el.getAttribute("aria-describedby");
  if (!describedBy) return "";
  return describedBy
    .trim()
    .split(/\s+/)
    .map((id) => doc.getElementById(id)?.textContent?.trim() ?? "")
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Asserts every text-labeled button inside `root` satisfies WCAG 2.2 SC 2.5.3
 * (Label in Name) with its normalized visible text contiguously at the start
 * of its computed accessible name.
 */
function assertTextButtonsLabelInName(root: ParentNode): number {
  const buttons = Array.from(root.querySelectorAll('button, [role="button"]'));
  let checkedCount = 0;

  for (const button of buttons) {
    if (button.closest('[hidden], [aria-hidden="true"], .hidden')) continue;
    const role = button.getAttribute("role");
    if (role && role !== "button") continue;

    const visibleText = getVisibleButtonText(button);
    const normalizedVisible = normalizeLabelText(visibleText);
    if (!normalizedVisible) continue;

    checkedCount += 1;
    const accessibleName = getAccessibleName(button);
    const normalizedName = normalizeLabelText(accessibleName);

    expect(
      normalizedName.startsWith(normalizedVisible),
      `WCAG 2.2 SC 2.5.3 violation on button:\n` +
        `  visible label:   "${visibleText}" (normalized: "${normalizedVisible}")\n` +
        `  accessible name: "${accessibleName}" (normalized: "${normalizedName}")`,
    ).toBe(true);
  }

  return checkedCount;
}

describe("WCAG 2.2 SC 2.5.3 Label in Name — shared primitives & affected components", () => {
  const clipboardWriteText = vi.fn<() => Promise<void>>();

  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    clipboardWriteText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardWriteText },
      configurable: true,
    });
  });

  describe("Guard helper", () => {
    it("catches an F96 mismatch when aria-label drops or contradicts visible text", () => {
      const { container } = render(
        <button type="button" aria-label="Rename project folder">
          My Thesis
        </button>,
      );

      expect(() => assertTextButtonsLabelInName(container)).toThrow(
        /WCAG 2\.2 SC 2\.5\.3 violation/,
      );
    });
  });

  describe("Shared primitives: KbdHint and Button", () => {
    it("KbdHint sets aria-hidden='true' by default so shortcut text stays out of accessible names", () => {
      const { container } = render(
        <button type="button" aria-keyshortcuts="Meta+Y">
          <span>Keep</span>
          <KbdHint className="ml-1">⌘Y</KbdHint>
        </button>,
      );

      const button = screen.getByRole("button");
      const kbd = container.querySelector('[data-slot="kbd-hint"]');

      expect(kbd).toBeInTheDocument();
      expect(kbd).toHaveAttribute("aria-hidden", "true");
      expect(getVisibleButtonText(button)).toBe("Keep");
      expect(getAccessibleName(button)).toBe("Keep");
      expect(assertTextButtonsLabelInName(container)).toBe(1);
    });

    it("Button links optional description via aria-describedby without altering accessible name", () => {
      const { container } = render(
        <Button description="Opens the rename dialog for this folder">
          My Thesis
        </Button>,
      );

      const button = screen.getByRole("button");
      expect(getAccessibleName(button)).toBe("My Thesis");
      expect(getAccessibleDescription(button)).toBe(
        "Opens the rename dialog for this folder",
      );
      expect(assertTextButtonsLabelInName(container)).toBe(1);
    });

    it("Button merges custom aria-describedby with description prop", () => {
      const { container } = render(
        <>
          <span id="extra-hint">Shortcut: Enter</span>
          <Button
            aria-describedby="extra-hint"
            description="Saves current edits"
          >
            Save
          </Button>
        </>,
      );

      const button = screen.getByRole("button");
      expect(getAccessibleName(button)).toBe("Save");
      expect(getAccessibleDescription(button)).toBe(
        "Shortcut: Enter Saves current edits",
      );
      expect(assertTextButtonsLabelInName(container)).toBe(1);
    });
  });

  describe("1. OllamaSetupHints", () => {
    it("uses visible model text as accessible name and exposes install hint via aria-describedby when connected", () => {
      const { container } = render(
        <OllamaSetupHints connected={true} chatModels={0} />,
      );

      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThanOrEqual(RECOMMENDED_OLLAMA_MODELS.length);

      for (const model of RECOMMENDED_OLLAMA_MODELS) {
        const btn = screen
          .getAllByRole("button")
          .find((b) => getVisibleButtonText(b).startsWith(model.label));
        expect(btn).toBeDefined();
        expect(getAccessibleName(btn!)).toContain(model.label);
        expect(getAccessibleName(btn!)).toContain(model.description);
        expect(getAccessibleDescription(btn!)).toBe(`Install ${model.label}`);
      }
    });

    it("exposes copy-command hint via aria-describedby when disconnected", () => {
      const { container } = render(
        <OllamaSetupHints connected={false} chatModels={0} />,
      );

      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThanOrEqual(RECOMMENDED_OLLAMA_MODELS.length);

      for (const model of RECOMMENDED_OLLAMA_MODELS) {
        const btn = screen
          .getAllByRole("button")
          .find((b) => getVisibleButtonText(b).startsWith(model.label));
        expect(btn).toBeDefined();
        expect(getAccessibleDescription(btn!)).toBe(
          `Copy install command for ${model.label}`,
        );
      }
    });
  });

  describe("2. OllamaEmbedSetupHints", () => {
    it("uses visible embedding model text as accessible name and exposes copy pull command via aria-describedby", () => {
      const { container } = render(<OllamaEmbedSetupHints connected={true} />);

      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThanOrEqual(1);

      const btn = screen
        .getAllByRole("button")
        .find((b) =>
          getVisibleButtonText(b).startsWith(FALLBACK_EMBED_MODEL.label),
        );
      expect(btn).toBeDefined();
      expect(getAccessibleName(btn!)).toContain(FALLBACK_EMBED_MODEL.label);
      expect(getAccessibleName(btn!)).toContain(
        FALLBACK_EMBED_MODEL.description,
      );
      expect(getAccessibleDescription(btn!)).toBe(
        `Copy pull command for ${FALLBACK_EMBED_MODEL.label}`,
      );
    });
  });

  describe("3. Sidebar project rename button", () => {
    it("uses projectName as accessible name and exposes Rename project folder via aria-describedby", () => {
      useDocumentStore.setState({
        projectRoot: "/projects/Resume 2026",
        activeFileId: "main-tex",
        files: [
          {
            id: "main-tex",
            name: "main.tex",
            relativePath: "main.tex",
            absolutePath: "/projects/Resume 2026/main.tex",
            type: "tex",
            isDirty: false,
            content: "\\documentclass{article}",
          },
        ],
        folders: [],
      });
      useVariantsStore.setState({
        ownerRoot: "/projects/Resume 2026",
        activeVariantId: null,
        variants: [],
      });

      const { container } = render(<Sidebar />);
      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThan(0);

      const renameButton = screen
        .getAllByRole("button")
        .find((b) => getVisibleButtonText(b) === "Resume 2026");
      expect(renameButton).toBeDefined();
      expect(getAccessibleName(renameButton!)).toBe("Resume 2026");
      expect(getAccessibleDescription(renameButton!)).toBe(
        "Rename project folder",
      );
      expect(renameButton).toHaveAttribute("title", "Rename project folder");
    });
  });

  describe("4. PdfPreview compile-error copy buttons", () => {
    const dummyPdfBytes = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
    ]);

    beforeEach(() => {
      useSettingsStore.setState({
        compilerBackend: "tectonic",
        autoCompile: true,
        pdfDarkMode: false,
        aiCompileAssist: false,
        agentBackend: "claude-code",
      });
      useDocumentStore.setState({
        projectRoot: "/mock/project",
        activeFileId: "root_typ",
        files: [
          {
            id: "root_typ",
            name: "main.typ",
            relativePath: "main.typ",
            absolutePath: "/mock/project/main.typ",
            type: "typst",
            isDirty: false,
            content: "= Main",
          },
        ],
        compileError: "Syntax error on line 1",
        isCompiling: false,
        pdfRevision: 0,
      });
    });

    it("syncs aria-label with Copy/Copied state in full-screen compile error view", async () => {
      const { container } = render(<PdfPreview />);

      expect(assertTextButtonsLabelInName(container)).toBeGreaterThan(0);

      const copyButton = screen.getByRole("button", {
        name: "Copy errors to clipboard",
      });
      expect(getVisibleButtonText(copyButton)).toBe("Copy");

      fireEvent.click(copyButton);

      await waitFor(() => {
        expect(getVisibleButtonText(copyButton)).toBe("Copied");
        expect(getAccessibleName(copyButton)).toBe(
          "Copied errors to clipboard",
        );
      });
      expect(assertTextButtonsLabelInName(container)).toBeGreaterThan(0);
    });

    it("syncs aria-label with Copy/Copied state in stale-PDF error overlay", async () => {
      useDocumentStore.getState().setPdfData(dummyPdfBytes, "root_typ");
      useDocumentStore.setState({
        compileError: "Syntax error on line 1",
      });

      const { container } = render(<PdfPreview />);
      expect(assertTextButtonsLabelInName(container)).toBeGreaterThan(0);

      fireEvent.click(screen.getByTitle("Expand error details"));

      const copyButton = screen.getByRole("button", {
        name: "Copy errors to clipboard",
      });
      expect(getVisibleButtonText(copyButton)).toBe("Copy");

      fireEvent.click(copyButton);

      await waitFor(() => {
        expect(getVisibleButtonText(copyButton)).toBe("Copied");
        expect(getAccessibleName(copyButton)).toBe(
          "Copied errors to clipboard",
        );
      });
      expect(assertTextButtonsLabelInName(container)).toBeGreaterThan(0);
    });
  });

  describe("5. ProposedChangesPanel", () => {
    const baseChange = {
      id: "chg-1",
      filePath: "main.tex",
      absolutePath: "/projects/resume/main.tex",
      toolName: "edit_file",
      oldContent: "old line",
      newContent: "new line",
      timestamp: Date.now(),
    };

    it("renders KbdHint with aria-hidden='true' and matches Keep and Undo visible labels", () => {
      const { container } = render(
        <ProposedChangesPanel
          change={baseChange}
          allChanges={[baseChange]}
          changeIndex={0}
          totalChanges={1}
          onKeep={vi.fn()}
          onUndo={vi.fn()}
        />,
      );

      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThanOrEqual(2);

      const keepButton = screen.getByRole("button", { name: "Keep" });
      const undoButton = screen.getByRole("button", { name: "Undo" });

      expect(keepButton).not.toHaveAttribute("aria-label");
      expect(undoButton).not.toHaveAttribute("aria-label");
      expect(keepButton).toHaveAttribute("aria-keyshortcuts", "Meta+Y");
      expect(undoButton).toHaveAttribute("aria-keyshortcuts", "Meta+N");

      const kbdHints = container.querySelectorAll('[data-slot="kbd-hint"]');
      expect(kbdHints.length).toBe(2);
      for (const hint of Array.from(kbdHints)) {
        expect(hint).toHaveAttribute("aria-hidden", "true");
      }
    });

    it("satisfies label-in-name across multi-file actions including confirm undo all", () => {
      const secondChange = {
        ...baseChange,
        id: "chg-2",
        filePath: "sections/experience.tex",
        absolutePath: "/projects/resume/sections/experience.tex",
      };

      const { container } = render(
        <ProposedChangesPanel
          change={baseChange}
          allChanges={[baseChange, secondChange]}
          changeIndex={0}
          totalChanges={2}
          onKeep={vi.fn()}
          onUndo={vi.fn()}
          onKeepAllFiles={vi.fn()}
          onUndoAllFiles={vi.fn()}
          onSelectFile={vi.fn()}
        />,
      );

      expect(assertTextButtonsLabelInName(container)).toBeGreaterThanOrEqual(4);

      const undoAllButton = screen.getByRole("button", {
        name: "Undo all 2 files",
      });
      fireEvent.click(undoAllButton);

      expect(assertTextButtonsLabelInName(container)).toBeGreaterThanOrEqual(5);
    });
  });

  describe("6. VersionCompare", () => {
    it("places Summarize changes at the start of aria-label and preserves file diff labels", async () => {
      const variant: VariantInfo = {
        id: "var-1",
        name: "Stripe SWE",
        path: "/projects/resume/.variants/var-1",
        jd: "Backend role",
        status: "draft",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      useVariantsStore.setState({
        ownerRoot: "/projects/resume",
        variants: [variant],
        activeVariantId: null,
      });
      useSettingsStore.setState({ aiCommentAssist: true });
      mockDiffVariant.mockResolvedValue([
        {
          filePath: "main.tex",
          status: "modified",
          oldContent: "Line A",
          newContent: "Line B",
        },
      ]);

      render(
        <VersionCompare
          target={variant}
          onClose={vi.fn()}
          masterLabel="Master"
        />,
      );

      const summarizeButton = await screen.findByRole("button", {
        name: "Summarize changes with AI",
      });
      expect(getVisibleButtonText(summarizeButton)).toBe("Summarize changes");
      expect(getAccessibleName(summarizeButton)).toBe(
        "Summarize changes with AI",
      );

      const checked = assertTextButtonsLabelInName(document.body);
      expect(checked).toBeGreaterThanOrEqual(2);
    });
  });

  describe("7. VersionSwitcher", () => {
    it("uses currentLabel as accessible name and exposes switchTitle via aria-describedby", () => {
      const config = spaceFeatureConfig({
        kind: "resume",
        name: "Resume",
        description: "",
        icon: "",
      });
      const variant: VariantInfo = {
        id: "var-1",
        name: "Stripe SWE",
        path: "/projects/resume/.variants/var-1",
        jd: "",
        status: "draft",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      useDocumentStore.setState({
        projectRoot: "/projects/resume",
      });
      useVariantsStore.setState({
        ownerRoot: "/projects/resume",
        variants: [variant],
        activeVariantId: "var-1",
        switching: false,
        sync: vi.fn(async () => {}),
      });

      const { container } = render(<VersionSwitcher config={config} />);
      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThanOrEqual(1);

      const trigger = screen
        .getAllByRole("button")
        .find((b) => getVisibleButtonText(b).startsWith("Stripe SWE"));
      expect(trigger).toBeDefined();
      expect(trigger).not.toHaveAttribute("aria-label");
      expect(getAccessibleName(trigger!)).toContain("Stripe SWE");
      expect(getAccessibleDescription(trigger!)).toBe(
        config.variantLabels.switchTitle,
      );
    });
  });

  describe("8. ChatFollowUpSuggestions", () => {
    it("uses short chip label as accessible name and exposes full prompt via aria-describedby", async () => {
      useSettingsStore.setState({ aiChatFollowUps: true });
      useClaudeChatStore.setState({
        activeTabId: "tab-1",
        tabs: [
          {
            id: "tab-1",
            title: "Chat",
            messages: [
              {
                id: "msg-1",
                type: "assistant",
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "text",
                      text: "I updated your resume summary and tightened the bullet points for clarity and measurable impact.",
                    },
                  ],
                },
              } as never,
            ],
            isStreaming: false,
            sessionId: null,
          } as never,
        ],
      });

      mockFetchChatFollowUps.mockResolvedValue([
        {
          label: "Tighten summary",
          prompt:
            "Tighten the executive summary to two concise lines highlighting distributed systems.",
        },
        {
          label: "Check page fit",
          prompt:
            "Verify the document still fits cleanly on one page after the edits.",
        },
      ]);

      const { container } = render(<ChatFollowUpSuggestions visible={true} />);

      const chip = await screen.findByRole("button", {
        name: "Tighten summary",
      });
      expect(chip).not.toHaveAttribute("aria-label");
      expect(getAccessibleDescription(chip)).toBe(
        "Tighten the executive summary to two concise lines highlighting distributed systems.",
      );
      expect(assertTextButtonsLabelInName(container)).toBe(2);
    });
  });

  describe("9. ResumeBulletControls", () => {
    it("uses suggestion label as accessible name and exposes full suggestion title via aria-describedby", () => {
      const { container } = render(
        <ResumeBulletControls
          currentCount={4}
          targetCount={3}
          suggestedTargets={[3, 4]}
          recommendedTarget={3}
          insights={["Missing quantified impact"]}
          insightSuggestionIds={{ "Missing quantified impact": "sug-1" }}
          aiSuggestions={[
            {
              id: "sug-1",
              kind: "refine",
              label: "Add metrics",
              title:
                "Rewrite each bullet to include concrete latency or revenue metrics",
              instruction: "Add metrics to each bullet",
              priority: 1,
            },
            {
              id: "sug-2",
              kind: "advice",
              label: "Trim filler",
              title: "Remove passive voice and redundant qualifiers",
              instruction: "Trim filler words",
              priority: 2,
            },
          ]}
          onTargetChange={vi.fn()}
          onApply={vi.fn()}
          onQuickApply={vi.fn()}
          onAiSuggestion={vi.fn()}
          onInsightClick={vi.fn()}
        />,
      );

      const checked = assertTextButtonsLabelInName(container);
      expect(checked).toBeGreaterThanOrEqual(5);

      const addMetricsChip = screen.getByRole("button", {
        name: "Add metrics",
      });
      expect(addMetricsChip).not.toHaveAttribute("aria-label");
      expect(getAccessibleDescription(addMetricsChip)).toBe(
        "Rewrite each bullet to include concrete latency or revenue metrics",
      );

      const insightButton = screen.getByRole("button", {
        name: "Missing quantified impact",
      });
      expect(getAccessibleDescription(insightButton)).toBe(
        "Apply suggested fix",
      );
    });
  });
});
