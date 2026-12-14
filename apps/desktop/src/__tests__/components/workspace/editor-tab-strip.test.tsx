import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorTabStrip } from "@/components/workspace/editor-tab-strip";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";

describe("EditorTabStrip", () => {
  beforeEach(() => {
    useEditorTabsStore.setState({
      tabs: [
        {
          id: "tab-1",
          title: "main.tex",
          path: "main.tex",
          isDirty: false,
          isPinned: false,
        },
        {
          id: "tab-2",
          title: "intro.tex",
          path: "sections/intro.tex",
          isDirty: true,
          isPinned: false,
        },
        {
          id: "tab-3",
          title: "refs.bib",
          path: "refs.bib",
          isDirty: false,
          isPinned: true,
        },
      ],
      activeTabId: "tab-1",
      tabHistory: ["tab-1"],
      agentTabIds: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders each tab as a button[role=tab] with no nested interactive children and a sibling size-6 close button", () => {
    render(<EditorTabStrip />);

    const tablist = screen.getByRole("tablist", { name: "Editor tabs" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(3);

    for (const [idx, title] of [
      "main.tex",
      "intro.tex",
      "refs.bib",
    ].entries()) {
      const tab = tabs[idx]!;
      expect(tab.tagName).toBe("BUTTON");
      expect(tab).toHaveAttribute("type", "button");
      expect(
        tab.querySelector("button, a, input, select, textarea, [tabindex]"),
      ).toBeNull();

      const closeBtn = screen.getByRole("button", { name: `Close ${title}` });
      expect(tab.contains(closeBtn)).toBe(false);
      expect(closeBtn.parentElement).toBe(tab.parentElement);
      expect(tab.nextElementSibling).toBe(closeBtn);
      expect(closeBtn.className).toContain("size-6");
    }
  });

  it("supports roving tabIndex, arrow/Home/End navigation, and click activation", async () => {
    const user = userEvent.setup();
    render(<EditorTabStrip />);

    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs[1]).toHaveAttribute("tabindex", "-1");
    expect(tabs[2]).toHaveAttribute("tabindex", "-1");

    tabs[0]!.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(tabs[1]);

    await user.keyboard("{Enter}");
    expect(useEditorTabsStore.getState().activeTabId).toBe("tab-2");

    await user.keyboard("{End}");
    expect(document.activeElement).toBe(tabs[2]);

    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(tabs[0]);

    await user.click(tabs[2]!);
    expect(useEditorTabsStore.getState().activeTabId).toBe("tab-3");
  });

  it("closes clean tabs via sibling close button or middle-click and prompts for dirty tabs", async () => {
    const user = userEvent.setup();
    render(<EditorTabStrip />);

    // Close clean tab via sibling close button
    await user.click(screen.getByRole("button", { name: "Close main.tex" }));
    expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
      "tab-2",
      "tab-3",
    ]);

    // Dirty tab prompts before closing
    await user.click(screen.getByRole("button", { name: "Close intro.tex" }));
    expect(
      screen.getByText(
        "intro.tex has unsaved changes. Do you want to close it without saving?",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
      "tab-2",
      "tab-3",
    ]);

    // Middle-click closes clean tab
    const refsTab = screen.getByRole("tab", { name: /refs\.bib/i });
    fireEvent.mouseDown(refsTab, { button: 1 });
    expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
      "tab-2",
    ]);
  });

  it("reorders tabs via drag-and-drop", () => {
    render(<EditorTabStrip />);

    const tab1 = screen.getByRole("tab", { name: /main\.tex/i });
    const tab2 = screen.getByRole("tab", { name: /intro\.tex/i });
    const wrapper1 = tab1.parentElement!;
    const wrapper2 = tab2.parentElement!;

    expect(wrapper1).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(wrapper1);
    fireEvent.dragOver(wrapper2);
    fireEvent.drop(wrapper2);

    expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
      "tab-2",
      "tab-1",
      "tab-3",
    ]);
  });
});
