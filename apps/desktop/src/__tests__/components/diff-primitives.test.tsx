import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  DiffActionBar,
  DiffGutter,
  DiffRow,
  DiffStatBadge,
} from "@/components/workspace/diff-primitives";
import { AskUserCard } from "@/components/claude-chat/tool-widgets";

describe("Shared diff primitives", () => {
  it("renders DiffRow with aligned dual line numbers, symbol gutter, and semantic diff tokens", () => {
    const { container } = render(
      <div>
        <DiffRow
          kind="add"
          showDualLineNumbers
          oldLineNumber={null}
          newLineNumber={114}
          text="Added line"
        />
        <DiffRow
          kind="del"
          showDualLineNumbers
          oldLineNumber={114}
          newLineNumber={null}
          text="Removed line"
        />
        <DiffRow
          kind="word"
          showDualLineNumbers
          oldLineNumber={117}
          newLineNumber={117}
          oldText="old token"
          newText="new token"
        />
      </div>,
    );

    const addRow = container.querySelector('[data-diff-kind="add"]');
    const delRow = container.querySelector('[data-diff-kind="del"]');
    const wordRow = container.querySelector('[data-diff-kind="word"]');

    expect(addRow?.className).toContain("bg-diff-add-bg");
    expect(addRow?.className).toContain("text-diff-add-foreground");
    expect(delRow?.className).toContain("bg-diff-remove-bg");
    expect(delRow?.className).toContain("text-diff-remove-foreground");
    expect(delRow?.innerHTML).toContain("line-through");
    expect(wordRow?.className).toContain("bg-diff-change-bg");
    expect(wordRow?.innerHTML).toContain("bg-diff-add-highlight");
    expect(wordRow?.innerHTML).toContain("bg-diff-remove-highlight");
  });

  it("renders DiffGutter with semantic foreground classes and no opacity degradation", () => {
    const { container } = render(<DiffGutter kind="add">42</DiffGutter>);
    const gutter = container.firstElementChild as HTMLElement;
    expect(gutter.textContent).toBe("42");
    expect(gutter.className).toContain("text-diff-add-foreground");
    expect(gutter.className).not.toMatch(/text-[^\s]+\/\d+/);
  });

  it("renders DiffStatBadge in pill and inline variants", () => {
    const { rerender, container } = render(
      <DiffStatBadge added={14} removed={6} variant="pill" />,
    );
    expect(screen.getByText("+14").className).toContain("bg-diff-add-bg");
    expect(screen.getByText("−6").className).toContain("bg-diff-remove-bg");

    rerender(<DiffStatBadge added={0} removed={0} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders DiffActionBar with accessible controls and shortcut hints", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    render(
      <DiffActionBar
        acceptLabel="Accept"
        rejectLabel="Reject"
        acceptShortcut="⌘Y"
        rejectShortcut="⌘N"
        onAccept={onAccept}
        onReject={onReject}
        variant="solid"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(onAccept).toHaveBeenCalledOnce();
    expect(onReject).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Accept" }).className).toContain(
      "bg-success",
    );
    expect(screen.getByRole("button", { name: "Reject" }).className).toContain(
      "bg-destructive",
    );
  });
});

describe("Shared AskUserCard primitive", () => {
  it("uses semantic info tokens for interactive and settled states", () => {
    const { container, rerender } = render(
      <AskUserCard
        interactive={true}
        headerLabel="Waiting for your answer"
        headerBadge="Formatting"
      >
        <p>Choose style</p>
      </AskUserCard>,
    );

    const card = container.querySelector('[data-slot="ask-user-card"]');
    expect(card?.className).toContain("border-info/50");
    expect(card?.className).toContain("bg-info/10");
    expect(screen.getByText("Formatting").className).toContain(
      "text-info-foreground",
    );

    rerender(
      <AskUserCard interactive={false} headerLabel="Question answered">
        <p>Done</p>
      </AskUserCard>,
    );
    expect(card?.className).toContain("border-info/25");
    expect(card?.className).toContain("bg-info/5");
  });
});
