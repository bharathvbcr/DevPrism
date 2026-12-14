import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(async () => {}),
}));

vi.mock("@/lib/ai-assist", () => ({
  aiComplete: vi.fn(async () => ""),
  canUseAiAssist: vi.fn(() => true),
  summarizeSection: vi.fn(async () => "Summary of markdown artifact."),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: vi.fn(() => ({
    loadDocument: vi.fn(async () => ({
      pageCount: 1,
      pageSizes: [[612, 792]],
    })),
    renderPage: vi.fn(async () => null),
    getStructuredText: vi.fn(async () => ({ blocks: [] })),
    getPageLinks: vi.fn(async () => []),
    destroyDocument: vi.fn(async () => {}),
  })),
}));

import { SelectionToolbar } from "@/components/workspace/editor/selection-toolbar";
import { OutlinePanel } from "@/components/workspace/outline-panel";
import { ArtifactPreview } from "@/components/workspace/preview/artifact-preview";
import { ImagePreview } from "@/components/workspace/editor/image-preview";
import { CommandPalette } from "@/components/command-palette";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

describe("Secondary workspace controls accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (typeof globalThis.IntersectionObserver === "undefined") {
      globalThis.IntersectionObserver = class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
        takeRecords = vi.fn(() => []);
        root = null;
        rootMargin = "";
        thresholds = [];
      } as unknown as typeof IntersectionObserver;
    }
    useSettingsStore.setState({
      aiAssistEnabled: true,
      aiSummarize: true,
      aiCommandPalette: true,
    });
  });

  it("gives SelectionToolbar prompt input an aria-label, focus-within ring wrapper, and aria-hidden icon", () => {
    render(
      <SelectionToolbar
        position={{ top: 10, left: 10 }}
        contextLabel="main.tex:1-2"
        actions={[]}
        onSendPrompt={vi.fn()}
        onAction={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    const input = screen.getByRole("textbox", {
      name: "Edit selection with AI",
    });
    expect(input).toBeInTheDocument();

    const wrapper = input.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper?.className).toContain("focus-within:border-ring");
    expect(wrapper?.className).toContain("focus-within:ring-[3px]");
    expect(wrapper?.className).toContain("focus-within:ring-ring/50");

    const sendBtn = screen.getByRole("button", { name: "Send prompt" });
    expect(sendBtn.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("gives OutlinePanel controls aria-labels, focus-visible ring, and aria-hidden decorative icons", () => {
    useDocumentStore.setState({
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/main.tex",
          content: "\\section{Intro}\n\\subsection{Background}",
          type: "tex",
          isDirty: false,
        },
      ],
    });

    render(<OutlinePanel />);

    const collapseBtn = screen.getByRole("button", { name: "Collapse All" });
    expect(collapseBtn).toBeInTheDocument();
    expect(collapseBtn.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );

    const filterInput = screen.getByRole("textbox", {
      name: "Filter headings",
    });
    expect(filterInput).toBeInTheDocument();

    fireEvent.change(filterInput, { target: { value: "Intro" } });

    const clearBtn = screen.getByRole("button", {
      name: "Clear heading filter",
    });
    expect(clearBtn).toBeInTheDocument();
    expect(clearBtn.className).toContain("focus-visible:ring-2");
    expect(clearBtn.className).toContain("focus-visible:ring-ring/50");
    expect(clearBtn.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });

  it("gives ArtifactPreview AI summary dismiss button an aria-label, focus-visible ring, and aria-hidden icon", async () => {
    useDocumentStore.setState({
      activeFileId: "notes.md",
      files: [
        {
          id: "notes.md",
          name: "notes.md",
          relativePath: "notes.md",
          absolutePath: "/mock/notes.md",
          content: "# Notes\nSome markdown content.",
          type: "other",
          isDirty: false,
        },
      ],
    });

    render(<ArtifactPreview />);

    const summarizeBtn = screen.getByRole("button", {
      name: "Summarize with AI",
    });
    fireEvent.click(summarizeBtn);

    const dismissBtn = await screen.findByRole("button", {
      name: "Dismiss AI summary",
    });
    expect(dismissBtn).toBeInTheDocument();
    expect(dismissBtn.className).toContain("focus-visible:ring-2");
    expect(dismissBtn.className).toContain("focus-visible:ring-ring/50");
    expect(dismissBtn.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });

  it("replaces bare outline-none with focus-visible inset ring on ImagePreview container", () => {
    const { container } = render(
      <ImagePreview
        file={{
          id: "img.png",
          name: "img.png",
          relativePath: "img.png",
          absolutePath: "/mock/img.png",
          content: "",
          type: "image",
          isDirty: false,
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        }}
        scale={1}
      />,
    );

    const previewContainer = container.querySelector('[tabindex="-1"]');
    expect(previewContainer).not.toBeNull();
    const classes = previewContainer?.className.split(/\s+/) ?? [];
    expect(classes).not.toContain("outline-none");
    expect(classes).toContain("focus-visible:outline-none");
    expect(classes).toContain("focus-visible:ring-2");
    expect(classes).toContain("focus-visible:ring-ring");
    expect(classes).toContain("focus-visible:ring-inset");
  });

  it("adds focus-within ring classes to CommandPalette input wrapper", () => {
    render(<CommandPalette />);

    fireEvent.keyDown(window, { key: "k", metaKey: true });

    const input = screen.getByPlaceholderText(
      "Type a command or ask about this project…",
    );
    const wrapper = input.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper?.className).toContain("focus-within:border-ring");
    expect(wrapper?.className).toContain("focus-within:ring-[3px]");
    expect(wrapper?.className).toContain("focus-within:ring-ring/50");
  });

  it("gives PdfViewer floating Find bar an aria-label and focus-within ring wrapper", () => {
    const { container } = render(
      <PdfViewer
        data={new Uint8Array([0x25, 0x50, 0x44, 0x46])}
        rootFileId="main.tex"
        scale={1}
      />,
    );

    const root = container.firstElementChild as HTMLElement;
    fireEvent.keyDown(root, { key: "f", metaKey: true });

    const findInput = screen.getByRole("textbox", { name: "Find in document" });
    expect(findInput).toBeInTheDocument();

    const wrapper = findInput.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper?.className).toContain("focus-within:border-ring");
    expect(wrapper?.className).toContain("focus-within:ring-[3px]");
    expect(wrapper?.className).toContain("focus-within:ring-ring/50");
    expect(wrapper?.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });
});
