import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const summarizeSectionMock = vi.fn<() => Promise<string>>();
const canUseAiAssistMock = vi.fn<() => boolean>();

vi.mock("@/lib/ai-assist", () => ({
  aiComplete: vi.fn(async () => ""),
  canUseAiAssist: () => canUseAiAssistMock(),
  summarizeSection: () => summarizeSectionMock(),
}));

import { CommandPalette } from "@/components/command-palette";
import { ImagePreview } from "@/components/workspace/editor/image-preview";
import { SelectionToolbar } from "@/components/workspace/editor/selection-toolbar";
import { OutlinePanel } from "@/components/workspace/outline-panel";
import { ArtifactPreview } from "@/components/workspace/preview/artifact-preview";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

describe("Secondary Workspace Controls & Floating Inputs Accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canUseAiAssistMock.mockReturnValue(true);
    summarizeSectionMock.mockResolvedValue("Concise AI summary of document.");
    useSettingsStore.setState({
      aiSummarize: true,
      aiCommandPalette: true,
      aiAssistEnabled: true,
    });
  });

  it("provides accessible names and IconButton controls in OutlinePanel", async () => {
    const user = userEvent.setup();
    useDocumentStore.setState({
      activeFileId: "main.tex",
      cursorPosition: 0,
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/main.tex",
          content:
            "\\section{Introduction}\n\\subsection{Background}\n\\section{Methods}",
          type: "tex",
          isDirty: false,
        },
      ],
    });

    render(<OutlinePanel />);

    const collapseToggle = screen.getByRole("button", { name: "Collapse All" });
    expect(collapseToggle).toHaveAttribute("type", "button");
    expect(collapseToggle.className).toContain("focus-visible:ring-[3px]");

    await user.click(collapseToggle);
    expect(
      screen.getByRole("button", { name: "Expand All" }),
    ).toBeInTheDocument();

    const filterInput = screen.getByRole("textbox", {
      name: "Filter headings",
    });
    await user.type(filterInput, "Methods");

    const clearBtn = screen.getByRole("button", {
      name: "Clear heading filter",
    });
    expect(clearBtn).toHaveAttribute("type", "button");
    await user.click(clearBtn);
    expect(filterInput).toHaveValue("");
  });

  it("uses IconButton with accessible name for AI summary Dismiss in ArtifactPreview", async () => {
    const user = userEvent.setup();
    useDocumentStore.setState({
      activeFileId: "notes.md",
      files: [
        {
          id: "notes.md",
          name: "notes.md",
          relativePath: "notes.md",
          absolutePath: "/mock/notes.md",
          content: "# Notes\nSome research notes to summarize.",
          type: "other",
          isDirty: false,
        },
      ],
    });

    render(<ArtifactPreview />);

    await user.click(screen.getByRole("button", { name: "Summarize with AI" }));
    expect(
      await screen.findByText("Concise AI summary of document."),
    ).toBeInTheDocument();

    const dismissButton = screen.getByRole("button", {
      name: "Dismiss AI summary",
    });
    expect(dismissButton).toHaveAttribute("type", "button");
    expect(dismissButton.className).toContain("focus-visible:ring-[3px]");

    await user.click(dismissButton);
    expect(
      screen.queryByText("Concise AI summary of document."),
    ).not.toBeInTheDocument();
  });

  it("applies focus-within-ring-inset and accessible name on SelectionToolbar prompt input", () => {
    render(
      <SelectionToolbar
        position={{ top: 20, left: 20 }}
        contextLabel="Selection"
        actions={[{ id: "rewrite", label: "Rewrite", icon: <span /> }]}
        onSendPrompt={vi.fn()}
        onAction={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    const promptInput = screen.getByRole("textbox", {
      name: "Edit selection with AI",
    });
    expect(promptInput.parentElement?.className).toContain(
      "focus-within-ring-inset",
    );
    expect(screen.getByRole("button", { name: "Send prompt" })).toHaveAttribute(
      "type",
      "button",
    );
    expect(screen.getByRole("button", { name: "Rewrite" })).toHaveAttribute(
      "type",
      "button",
    );
  });

  it("applies focus-within-ring-inset and accessible name on CommandPalette input", () => {
    render(<CommandPalette />);

    act(() => {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
    });

    const input = screen.getByRole("combobox", {
      name: "Command palette",
    });
    expect(input).toHaveAttribute("aria-label", "Command palette search");
    expect(input.parentElement?.className).toContain("focus-within-ring-inset");
  });

  it("applies focus-visible-ring-inset instead of bare outline-none on ImagePreview container", () => {
    const { container } = render(
      <ImagePreview
        scale={1}
        file={{
          id: "fig.png",
          name: "fig.png",
          relativePath: "fig.png",
          absolutePath: "/mock/fig.png",
          content: "",
          type: "image",
          isDirty: false,
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        }}
      />,
    );

    const focusableContainer = container.querySelector('[tabindex="-1"]');
    expect(focusableContainer).not.toBeNull();
    expect(focusableContainer?.className).toContain("focus-visible-ring-inset");
    expect(focusableContainer?.className).not.toContain("outline-none");
  });
});
