import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  InteractiveCard,
  InteractiveCardActions,
  InteractiveCardTrigger,
} from "@/components/ui/card";
import { ViewShell } from "@/components/ui/view-shell";
import { FocusableViewport } from "@/components/ui/focusable-viewport";

describe("InteractiveCard primitive", () => {
  it("activates via click, Enter, and Space without nesting interactive elements", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onSecondary = vi.fn();

    render(
      <InteractiveCard active={false}>
        <div className="flex items-start justify-between">
          <InteractiveCardTrigger onClick={onSelect}>
            Resume Variant A
          </InteractiveCardTrigger>
          <InteractiveCardActions>
            <button type="button" onClick={onSecondary}>
              Tailor
            </button>
          </InteractiveCardActions>
        </div>
      </InteractiveCard>,
    );

    const trigger = screen.getByRole("button", { name: "Resume Variant A" });
    const secondary = screen.getByRole("button", { name: "Tailor" });

    expect(trigger).toHaveAttribute("type", "button");
    expect(trigger.className).toContain("after:inset-0");
    expect(trigger.className).toContain("focus-visible:ring-2");
    expect(trigger.contains(secondary)).toBe(false);

    // Keyboard activation via Enter and Space
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(1);

    await user.keyboard(" ");
    expect(onSelect).toHaveBeenCalledTimes(2);

    // Elevated secondary action activates independently
    await user.click(secondary);
    expect(onSecondary).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("reflects active state via data-active", () => {
    const { container } = render(
      <InteractiveCard active>
        <InteractiveCardTrigger aria-current="true">
          Active Card
        </InteractiveCardTrigger>
      </InteractiveCard>,
    );

    const card = container.querySelector('[data-slot="interactive-card"]');
    expect(card).toHaveAttribute("data-active", "true");
    expect(screen.getByRole("button", { name: "Active Card" })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });
});

describe("ViewShell primitive", () => {
  it("renders a <main> landmark labelled by a single <h1> heading", () => {
    render(
      <ViewShell title="Workspace" visuallyHiddenTitle>
        <div>Body content</div>
      </ViewShell>,
    );

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "Workspace",
    });
    const main = screen.getByRole("main", { name: "Workspace" });

    expect(heading).toHaveClass("sr-only");
    expect(main).toContainElement(heading);
    expect(screen.getByText("Body content")).toBeInTheDocument();
  });

  it("supports renderHeader for views that place <h1> inside <header>", () => {
    render(
      <ViewShell
        title="Career"
        renderHeader={(heading) => <header>{heading}</header>}
        footer={<div data-testid="footer-slot">Footer</div>}
      >
        <p>Main section</p>
      </ViewShell>,
    );

    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent("Career");
    expect(headings[0]).not.toHaveClass("sr-only");

    const main = screen.getByRole("main", { name: "Career" });
    expect(main).toContainElement(screen.getByText("Main section"));
    expect(screen.getByTestId("footer-slot")).toBeInTheDocument();
  });
});

describe("FocusableViewport primitive", () => {
  it("is keyboard-focusable via Tab with visible inset focus ring classes and forwards ref", async () => {
    const user = userEvent.setup();
    const ref = createRef<HTMLDivElement>();
    const onMouseDown = vi.fn();

    render(
      <FocusableViewport
        ref={ref}
        aria-label="Preview viewport"
        data-local-zoom-shortcuts="true"
        onMouseDown={onMouseDown}
      >
        <div>Canvas</div>
      </FocusableViewport>,
    );

    const viewport = screen.getByLabelText("Preview viewport");
    expect(ref.current).toBe(viewport);
    expect(viewport).toHaveAttribute("tabindex", "0");
    expect(viewport).toHaveAttribute("data-slot", "focusable-viewport");
    expect(viewport).toHaveAttribute("data-local-zoom-shortcuts", "true");
    expect(viewport.className).toContain("focus-visible:ring-2");
    expect(viewport.className).toContain("focus-visible:ring-ring");
    expect(viewport.className).toContain("focus-visible:ring-inset");

    await user.tab();
    expect(viewport).toHaveFocus();
  });
});
