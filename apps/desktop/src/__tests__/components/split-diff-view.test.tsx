import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SplitDiffView } from "@/components/workspace/split-diff-view";
import { TailoringDiffReview } from "@/components/workspace/tailoring-studio/tailoring-diff-review";
import { ProposedChangesPanel } from "@/components/claude-chat/proposed-changes-panel";
import { lineDiff } from "@/lib/line-diff";
import { toDisplayDiffRows } from "@/lib/diff-display";

describe("Shared SplitDiffView", () => {
  const masterText = [
    "EXPERIENCE",
    "- Reduced p99 latency by 42% by migrating microservices to Go",
    "- Maintained internal CI/CD scripts",
    "SKILLS: Go, Python",
  ].join("\n");

  const tailoredText = [
    "EXPERIENCE",
    "- Reduced p99 latency by 42% by re-architecting distributed Go microservices",
    "- Automated zero-downtime Kubernetes deployments",
    "SKILLS: Go, Python",
  ].join("\n");

  it("renders aligned columns with line numbers, row highlights, and inline word diffs in a single scroll container", () => {
    const rows = toDisplayDiffRows(lineDiff(masterText, tailoredText));
    const { container } = render(
      <SplitDiffView
        rows={rows}
        leftLabel="Master Resume"
        rightLabel="Tailored Output"
      />,
    );

    const scrollContainer = container.querySelector(
      '[data-slot="split-diff-view"]',
    );
    expect(scrollContainer).toBeInTheDocument();
    expect(scrollContainer?.className).toContain("overflow-auto");
    expect(screen.getByText("Master Resume")).toBeInTheDocument();
    expect(screen.getByText("Tailored Output")).toBeInTheDocument();

    // Context rows exist
    const contextRows = container.querySelectorAll(
      '[data-diff-kind="context"]',
    );
    expect(contextRows.length).toBe(2);

    // Line-level del and add rows or word-diff rows are highlighted
    const changedRows = container.querySelectorAll(
      '[data-diff-kind="word"], [data-diff-kind="del"], [data-diff-kind="add"]',
    );
    expect(changedRows.length).toBeGreaterThan(0);

    // Line numbers rendered
    expect(screen.getAllByText("1").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("4").length).toBeGreaterThanOrEqual(2);
  });

  it("renders pure del and add rows with empty opposite slots and independent line numbers", () => {
    const rows = toDisplayDiffRows(
      lineDiff(
        "line 1\nremoved line\nline 3",
        "line 1\nadded A\nadded B\nline 3",
      ),
    );
    const { container } = render(<SplitDiffView rows={rows} />);

    const delRows = container.querySelectorAll('[data-diff-kind="del"]');
    const addRows = container.querySelectorAll('[data-diff-kind="add"]');
    expect(delRows.length).toBe(1);
    expect(addRows.length).toBe(2);

    // Strikethrough applied to removed line with semantic del token
    expect(delRows[0].innerHTML).toContain("line-through");
    expect(delRows[0].innerHTML).toContain("bg-diff-del-bg");
    // Semantic add token applied to added lines (no hardcoded palette classes)
    expect(addRows[0].innerHTML).toContain("bg-diff-add-bg");
    expect(container.innerHTML).not.toMatch(
      /\b(?:bg|text|border)-(?:emerald|amber|rose|red|zinc)-/,
    );
  });

  it("renders inline word highlights in TailoringDiffReview Side-by-Side mode without raw pre panes", () => {
    const { container } = render(
      <TailoringDiffReview
        masterContent={"Line A\nOld phrasing here\nLine C"}
        tailoredContent={"Line A\nNew phrasing here\nLine C"}
        atsScore={91}
        metricsPreserved={true}
        phasesCompleted={4}
        onAccept={vi.fn(async () => {})}
        onDiscard={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Side-by-Side/i }));

    expect(
      container.querySelector('[data-slot="split-diff-view"]'),
    ).toBeInTheDocument();
    expect(container.querySelectorAll("pre").length).toBe(0);

    const wordRows = container.querySelectorAll('[data-diff-kind="word"]');
    expect(wordRows.length).toBe(1);
    // Left side highlights deleted word "Old", right side highlights added word "New"
    expect(wordRows[0].textContent).toContain("Old");
    expect(wordRows[0].textContent).toContain("New");
    expect(wordRows[0].innerHTML).toContain("line-through");
    expect(wordRows[0].innerHTML).toContain("bg-diff-add-bg");
    expect(wordRows[0].innerHTML).toContain("bg-diff-del-bg");
    expect(container.innerHTML).not.toMatch(
      /\b(?:bg|text|border)-(?:emerald|amber|rose|red|zinc)-/,
    );
  });

  it("reuses shared SplitDiffView in ProposedChangesPanel split mode", () => {
    const change = {
      id: "chg-1",
      filePath: "main.typ",
      absolutePath: "/projects/resume/main.typ",
      toolName: "edit_file",
      oldContent: "alpha\nbeta old\ngamma",
      newContent: "alpha\nbeta new\ngamma",
      timestamp: Date.now(),
    };

    const { container } = render(
      <ProposedChangesPanel
        change={change}
        allChanges={[change]}
        changeIndex={0}
        totalChanges={1}
        onKeep={vi.fn()}
        onUndo={vi.fn()}
      />,
    );

    const splitToggle = screen.getByRole("button", {
      name: /Switch to side-by-side diff/i,
    });
    fireEvent.click(splitToggle);

    expect(
      container.querySelector('[data-slot="split-diff-view"]'),
    ).toBeInTheDocument();
    expect(screen.getByText("Before")).toBeInTheDocument();
    expect(screen.getByText("After")).toBeInTheDocument();
    expect(container.querySelectorAll('[data-diff-kind="word"]').length).toBe(
      1,
    );
  });
});
