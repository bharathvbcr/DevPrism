import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ProposedChangesPanel } from "@/components/claude-chat/proposed-changes-panel";
import { formatModShortcut } from "@/lib/chat-drawer-events";

const sampleChange = {
  id: "chg-1",
  filePath: "sections/introduction/motivation.tex",
  absolutePath: "/project/sections/introduction/motivation.tex",
  toolName: "edit_file",
  oldContent: "\\section{Intro}\nOld line\n",
  newContent: "\\section{Intro}\nNew line\n",
  timestamp: Date.now(),
};

describe("ProposedChangesPanel container queries and formatModShortcut", () => {
  const originalPlatform = navigator.platform;

  afterEach(() => {
    Object.defineProperty(navigator, "platform", {
      value: originalPlatform,
      configurable: true,
    });
  });

  it("applies @container on the root and responsive container-query wrapping classes on header and shortcut badges", () => {
    Object.defineProperty(navigator, "platform", {
      value: "MacIntel",
      configurable: true,
    });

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

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("@container");

    const header = root.firstElementChild as HTMLElement;
    expect(header.className).toContain("flex-wrap");
    expect(header.className).toContain("@[34rem]:grid");
    expect(header.className).toContain(
      "@[34rem]:grid-cols-[auto_minmax(0,1fr)_auto]",
    );

    const kbds = container.querySelectorAll("kbd");
    expect(kbds).toHaveLength(2);
    expect(kbds[0].textContent).toBe("⌘Y");
    expect(kbds[1].textContent).toBe("⌘N");
    expect(kbds[0].className).toContain("hidden");
    expect(kbds[0].className).toContain("@[26rem]:inline");
    expect(kbds[1].className).toContain("hidden");
    expect(kbds[1].className).toContain("@[26rem]:inline");
  });

  it("renders Ctrl+Y and Ctrl+N shortcut badges on Windows and Linux", () => {
    Object.defineProperty(navigator, "platform", {
      value: "Win32",
      configurable: true,
    });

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

    const kbds = container.querySelectorAll("kbd");
    expect(kbds[0].textContent).toBe("Ctrl+Y");
    expect(kbds[1].textContent).toBe("Ctrl+N");

    const keepBtn = screen.getByRole("button", { name: "Keep" });
    const undoBtn = screen.getByRole("button", { name: "Undo" });
    expect(keepBtn).toHaveAttribute("title", "Keep (Ctrl+Y)");
    expect(undoBtn).toHaveAttribute("title", "Undo (Ctrl+N)");
  });

  it("formatModShortcut renders macOS and Windows/Linux variants accurately", () => {
    expect(formatModShortcut("Y", { platform: "MacIntel" })).toBe("⌘Y");
    expect(formatModShortcut("N", { platform: "MacIntel" })).toBe("⌘N");
    expect(formatModShortcut("J", { shift: true, platform: "MacIntel" })).toBe(
      "⌘⇧J",
    );

    expect(formatModShortcut("Y", { platform: "Win32" })).toBe("Ctrl+Y");
    expect(formatModShortcut("N", { platform: "Win32" })).toBe("Ctrl+N");
    expect(formatModShortcut("Y", { platform: "Linux x86_64" })).toBe("Ctrl+Y");
    expect(formatModShortcut("N", { platform: "Linux x86_64" })).toBe("Ctrl+N");
    expect(
      formatModShortcut("J", { shift: true, platform: "Linux x86_64" }),
    ).toBe("Ctrl+Shift+J");
  });
});
