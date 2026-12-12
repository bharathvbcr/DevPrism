import React, { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ProblemsDock } from "@/components/workspace/problems-dock";
import { MasterVariantCard } from "@/components/workspace/resume-organizer/master-variant-card";
import { VariantCard } from "@/components/workspace/resume-organizer/variant-card";
import { WorkspaceLayout } from "@/components/workspace/workspace-layout";
import { CareerView } from "@/components/career/career-view";
import { CommandPalette } from "@/components/command-palette";
import { ImagePreview } from "@/components/workspace/editor/image-preview";
import { PdfViewer } from "@/components/workspace/preview/pdf-viewer";
import { App } from "@/App";

import { useDocumentStore } from "@/stores/document-store";
import { useVariantsStore } from "@/stores/variants-store";
import { useCommentsStore } from "@/stores/comments-store";
import { useCareerStore } from "@/stores/career-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { isTauri } from "@/lib/runtime/is-tauri";
import * as jumpToFileLineModule from "@/lib/editor/jump-to-file-line";
import { typstDiagnosticsRegistry } from "@/lib/typst-diagnostics";
import type { VariantInfo } from "@/lib/tauri/variants";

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

vi.mock("react-resizable-panels", () => {
  const PanelGroup = ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>;

  const Panel = forwardRef(
    (
      {
        children,
        className,
      }: {
        children: React.ReactNode;
        className?: string;
      },
      ref,
    ) => {
      useImperativeHandle(ref, () => ({
        getSize: () => 15,
        resize: () => {},
        collapse: () => {},
        expand: () => {},
        isCollapsed: () => false,
        isExpanded: () => true,
        getId: () => "panel",
      }));
      return <div className={className}>{children}</div>;
    },
  );
  Panel.displayName = "MockPanel";

  const PanelResizeHandle = ({
    children,
    className,
  }: {
    children?: React.ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>;

  return { Panel, PanelGroup, PanelResizeHandle };
});

vi.mock("@/components/workspace/editor/latex-editor", () => ({
  LatexEditor: () => <div data-testid="latex-editor" />,
}));
vi.mock("@/components/workspace/editor/rich/rich-latex-editor", () => ({
  RichLatexEditor: () => <div data-testid="rich-latex-editor" />,
}));
vi.mock("@/components/workspace/preview/artifact-preview", () => ({
  ArtifactPreview: () => <div data-testid="artifact-preview" />,
}));
vi.mock("@/components/workspace/editor-tab-strip", () => ({
  EditorTabStrip: () => <div data-testid="editor-tab-strip" />,
}));
vi.mock("@/components/workspace/workspace-banner-bar", () => ({
  WorkspaceBannerBar: () => null,
}));
vi.mock("@/components/workspace/space-features-bar", () => ({
  SpaceFeaturesBar: () => null,
}));
vi.mock("@/components/claude-chat/claude-chat-drawer", () => ({
  ClaudeChatDrawer: () => <div data-testid="claude-chat-drawer" />,
}));
vi.mock("@/hooks/use-compile-request", () => ({
  useCompileRequest: () => {},
}));
vi.mock("@/components/career/career-database-tab", () => ({
  CareerDatabaseTab: () => <div data-testid="tab-database">Database</div>,
}));
vi.mock("@/components/career/career-knowledge-tab", () => ({
  CareerKnowledgeTab: () => <div data-testid="tab-knowledge">Knowledge</div>,
}));
vi.mock("@/components/career/career-synthesize-tab", () => ({
  CareerSynthesizeTab: () => <div data-testid="tab-synthesize">Synthesize</div>,
}));
vi.mock("@/components/debug/debug-page", () => ({
  DebugPage: () => <div data-testid="debug-page-body">Debug Logs</div>,
}));
vi.mock("@/components/environment-onboarding", () => ({
  EnvironmentOnboarding: () => null,
}));
vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  getCachedDocument: () => null,
  getOrOpenDocument: vi.fn(
    () =>
      new Promise(() => {
        // Keep pending in unit test to avoid WASM loading
      }),
  ),
}));

const sampleVariant: VariantInfo = {
  id: "v-staff-eng",
  name: "Staff Platform Engineer",
  status: "interview",
  company: "Acme Corp",
  role: "Staff Engineer",
  atsScore: 91,
  jd: "TypeScript React Rust accessibility",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  path: "/tmp/project/variants/v-staff-eng",
};

describe("Accessibility primitives adoption across all nine components", () => {
  beforeEach(() => {
    if (typeof globalThis.IntersectionObserver === "undefined") {
      globalThis.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof IntersectionObserver;
    }
    vi.mocked(isTauri).mockReturnValue(true);
    typstDiagnosticsRegistry.clear();
    useDocumentStore.setState({
      initialized: true,
      projectRoot: "/tmp/paper-project",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/tmp/paper-project/main.tex",
          type: "tex",
          content: "\\section{Intro}",
          isDirty: false,
        },
      ],
      folders: [],
      activeFileId: "main.tex",
      compileError: "! Undefined control sequence.\nl.12 \\foo",
    });
    useVariantsStore.setState({
      variants: [sampleVariant],
      ownerRoot: "/tmp/paper-project",
      activeVariantId: "v-staff-eng",
    });
    useCommentsStore.setState({ comments: [] });
    useCareerStore.setState({
      careerOpen: false,
      activeTab: "database",
      blocks: [],
      personas: [],
      loading: false,
      error: null,
      loadAll: vi.fn(async () => {}),
      closeCareer: vi.fn(),
    });
    useSetupFlowStore.setState({
      onboardingComplete: true,
      onboardingDeferred: true,
    });
    useClaudeSetupStore.setState({ status: "ready" });
    useUvSetupStore.setState({ status: "ready" });
    useSpacesStore.setState({ pendingPickerSection: null });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("ProblemsDock renders native buttons and activates rows on Enter and Space", async () => {
    const user = userEvent.setup();
    const jumpSpy = vi
      .spyOn(jumpToFileLineModule, "jumpToFileLine")
      .mockImplementation(() => true);

    render(<ProblemsDock isOpen={true} onToggle={vi.fn()} />);

    const rowButton = screen.getByRole("button", {
      name: /Undefined control sequence/i,
    });
    expect(rowButton.tagName).toBe("BUTTON");
    expect(rowButton).toHaveAttribute("type", "button");
    expect(rowButton.className).toContain("focus-visible:ring-[3px]");

    rowButton.focus();
    await user.keyboard("{Enter}");
    expect(jumpSpy).toHaveBeenCalledWith("main.tex", 12, 1);

    await user.keyboard(" ");
    expect(jumpSpy).toHaveBeenCalledTimes(2);
  });

  it("MasterVariantCard activates via Enter and Space without double-firing nested Tailor button", async () => {
    const user = userEvent.setup();
    const switchTo = vi.fn(async () => {});
    const onTailorClick = vi.fn();
    useVariantsStore.setState({
      activeVariantId: "v-staff-eng",
      switchTo,
    });

    const { container } = render(
      <MasterVariantCard onTailorClick={onTailorClick} />,
    );

    // No clickable div wrapper
    const card = container.querySelector('[data-slot="interactive-card"]');
    expect(card).not.toBeNull();

    const trigger = screen.getByRole("button", { name: "Master Resume" });
    expect(trigger).toHaveAttribute("type", "button");

    trigger.focus();
    await user.keyboard("{Enter}");
    expect(switchTo).toHaveBeenCalledWith(null, { resetTabs: true });

    await user.keyboard(" ");
    expect(switchTo).toHaveBeenCalledTimes(2);

    const tailorBtn = screen.getByRole("button", { name: /Tailor New/i });
    await user.click(tailorBtn);
    expect(onTailorClick).toHaveBeenCalledTimes(1);
    expect(switchTo).toHaveBeenCalledTimes(2);
  });

  it("VariantCard activates via Enter and Space and keeps nested actions isolated", async () => {
    const user = userEvent.setup();
    const switchTo = vi.fn(async () => {});
    useVariantsStore.setState({
      activeVariantId: null,
      switchTo,
    });

    render(
      <VariantCard
        variant={sampleVariant}
        onBindJd={vi.fn()}
        onEdit={vi.fn()}
        onTailor={vi.fn()}
        onCompare={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Staff Platform Engineer",
    });
    expect(trigger).toHaveAttribute("type", "button");

    trigger.focus();
    await user.keyboard("{Enter}");
    expect(switchTo).toHaveBeenCalledWith("v-staff-eng", { resetTabs: true });

    await user.keyboard(" ");
    expect(switchTo).toHaveBeenCalledTimes(2);

    const menuButton = screen.getByRole("button", {
      name: "More actions for Staff Platform Engineer",
    });
    expect(trigger.contains(menuButton)).toBe(false);
  });

  it("App Debug Panel renders as an accessible Radix Dialog and closes on Escape", async () => {
    const user = userEvent.setup();
    useDocumentStore.setState({ projectRoot: null });

    render(<App />);

    act(() => {
      window.dispatchEvent(new CustomEvent("toggle-debug-panel"));
    });

    const dialog = await screen.findByRole("dialog", { name: "Debug Panel" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const closeBtn = screen.getByRole("button", {
      name: /Close \(Ctrl\+Shift\+D\)/i,
    });
    closeBtn.focus();
    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Debug Panel" })).toBeNull();
    });
  });

  it("WorkspaceLayout exposes <main> and <h1> landmarks and aria-pressed on Activity Bar toggles", async () => {
    const user = userEvent.setup();
    render(<WorkspaceLayout />);

    const main = screen.getByRole("main", {
      name: "paper-project Workspace",
    });
    const heading = screen.getByRole("heading", {
      level: 1,
      name: "paper-project Workspace",
    });
    expect(main).toContainElement(heading);

    const problemsToggle = screen.getByRole("button", {
      name: "Problems & Diagnostics",
    });
    const assistantToggle = screen.getByRole("button", {
      name: "Toggle AI Assistant",
    });

    expect(problemsToggle).toHaveAttribute("aria-pressed", "false");
    expect(assistantToggle).toHaveAttribute("aria-pressed", "false");

    await user.click(problemsToggle);
    expect(problemsToggle).toHaveAttribute("aria-pressed", "true");

    assistantToggle.focus();
    await user.keyboard(" ");
    expect(assistantToggle).toHaveAttribute("aria-pressed", "true");
  });

  it("CareerView exposes <main> and <h1> landmarks in both desktop and browser states", () => {
    const { unmount } = render(<CareerView />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Career" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Career" })).toBeInTheDocument();
    unmount();

    vi.mocked(isTauri).mockReturnValue(false);
    render(<CareerView />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Career" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Career" })).toBeInTheDocument();
  });

  it("CommandPalette wraps Command.Input in a focus-within ring container", async () => {
    render(<CommandPalette />);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true }),
      );
    });

    const input = await screen.findByPlaceholderText(
      /Type a command or ask about this project/i,
    );
    const wrapper = input.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper?.className).toContain("focus-within:ring-2");
    expect(wrapper?.className).toContain("focus-within:ring-ring");
  });

  it("ImagePreview and PdfViewer adopt FocusableViewport with visible inset focus rings", () => {
    const { container: imgContainer } = render(
      <ImagePreview
        file={{
          id: "fig1.png",
          name: "fig1.png",
          relativePath: "fig1.png",
          absolutePath: "/tmp/paper-project/fig1.png",
          type: "image",
          content: "",
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
          isDirty: false,
        }}
        scale={1}
      />,
    );

    const imgViewport = imgContainer.querySelector(
      '[data-slot="focusable-viewport"]',
    );
    expect(imgViewport).not.toBeNull();
    expect(imgViewport).toHaveAttribute("tabindex", "0");
    expect(imgViewport?.className).toContain("focus-visible:ring-2");
    expect(imgViewport?.className).toContain("focus-visible:ring-ring");
    expect(imgViewport?.className).toContain("focus-visible:ring-inset");

    const { container: pdfContainer } = render(
      <PdfViewer
        data={new Uint8Array([37, 80, 68, 70])}
        scale={1}
        rootFileId="main.tex"
        isActive
      />,
    );

    const pdfViewport = pdfContainer.querySelector(
      '[data-slot="focusable-viewport"]',
    );
    expect(pdfViewport).not.toBeNull();
    expect(pdfViewport).toHaveAttribute("tabindex", "0");
    expect(pdfViewport?.className).toContain("focus-visible:ring-2");
    expect(pdfViewport?.className).toContain("focus-visible:ring-ring");
    expect(pdfViewport?.className).toContain("focus-visible:ring-inset");
  });
});
