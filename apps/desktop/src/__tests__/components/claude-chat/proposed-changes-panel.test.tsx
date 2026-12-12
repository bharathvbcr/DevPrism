import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProposedChangesPanel } from "@/components/claude-chat/proposed-changes-panel";
import type { ProposedChange } from "@/stores/proposed-changes-store";

const sampleChange: ProposedChange = {
  id: "chg-1",
  filePath: "sections/introduction/motivation.tex",
  absolutePath: "/proj/sections/introduction/motivation.tex",
  toolName: "edit_file",
  oldContent: "line one\nold line\nline three",
  newContent: "line one\nnew line\nadded line\nline three",
  timestamp: Date.now(),
};

describe("ProposedChangesPanel responsive header and OS shortcut labels", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(
    window.navigator,
    "platform",
  );
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );

  let resizeCallback: ResizeObserverCallback | null = null;
  let mockWidth = 800;

  beforeEach(() => {
    mockWidth = 800;
    resizeCallback = null;

    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => mockWidth,
    });

    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(window.navigator, "platform", originalPlatform);
    }
    if (originalClientWidth) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientWidth",
        originalClientWidth,
      );
    }
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function setPlatform(platform: string) {
    Object.defineProperty(window.navigator, "platform", {
      configurable: true,
      value: platform,
    });
  }

  it("switches to stacked layout at 360px while keeping filename and diff stats visible and hiding kbd badges", () => {
    setPlatform("MacIntel");
    mockWidth = 360;

    const { container } = render(
      <ProposedChangesPanel
        change={sampleChange}
        allChanges={[sampleChange]}
        changeIndex={0}
        totalChanges={1}
        onKeep={vi.fn()}
        onUndo={vi.fn()}
      />,
    );

    const header = container.querySelector('[data-header-layout="stacked"]');
    expect(header).not.toBeNull();
    expect(
      screen.getByText("sections/introduction/motivation.tex"),
    ).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
    expect(screen.getByText("−1")).toBeInTheDocument();

    // Below 420px, <kbd> badges are hidden but shortcut hints remain in button titles
    expect(container.querySelectorAll("kbd")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Keep" })).toHaveAttribute(
      "title",
      "Keep (⌘Y)",
    );
    expect(screen.getByRole("button", { name: "Undo" })).toHaveAttribute(
      "title",
      "Undo (⌘N)",
    );

    // Expanding back to wide width switches to inline layout and shows <kbd> badges
    mockWidth = 720;
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container.querySelector('[data-header-layout="inline"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll("kbd")).toHaveLength(2);
  });

  it("renders macOS shortcut badges as ⌘Y and ⌘N", () => {
    setPlatform("MacIntel");
    mockWidth = 720;

    const { container } = render(
      <ProposedChangesPanel
        change={sampleChange}
        allChanges={[sampleChange]}
        changeIndex={0}
        totalChanges={1}
        onKeep={vi.fn()}
        onUndo={vi.fn()}
      />,
    );

    const kbds = Array.from(container.querySelectorAll("kbd")).map(
      (el) => el.textContent,
    );
    expect(kbds).toEqual(["⌘Y", "⌘N"]);
  });

  it("renders Windows and Linux shortcut badges as Ctrl+Y and Ctrl+N", () => {
    for (const platform of ["Win32", "Linux x86_64"]) {
      setPlatform(platform);
      mockWidth = 720;

      const { container, unmount } = render(
        <ProposedChangesPanel
          change={sampleChange}
          allChanges={[sampleChange]}
          changeIndex={0}
          totalChanges={1}
          onKeep={vi.fn()}
          onUndo={vi.fn()}
        />,
      );

      const kbds = Array.from(container.querySelectorAll("kbd")).map(
        (el) => el.textContent,
      );
      expect(kbds).toEqual(["Ctrl+Y", "Ctrl+N"]);
      expect(screen.getByRole("button", { name: "Keep" })).toHaveAttribute(
        "title",
        "Keep (Ctrl+Y)",
      );
      expect(screen.getByRole("button", { name: "Undo" })).toHaveAttribute(
        "title",
        "Undo (Ctrl+N)",
      );
      unmount();
    }
  });
});
