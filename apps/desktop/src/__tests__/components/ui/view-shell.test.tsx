import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  ViewShell,
  ViewShellHeading,
  ViewShellMain,
} from "@/components/ui/view-shell";

describe("ViewShell", () => {
  it("renders a single main landmark with an sr-only h1 wired via aria-labelledby", () => {
    render(
      <ViewShell skipToMainLabel="Skip to workspace">
        <ViewShellMain srOnlyHeading="My Thesis">
          <p>Editor content</p>
        </ViewShellMain>
      </ViewShell>,
    );

    const main = screen.getByRole("main", { name: "My Thesis" });
    expect(main).toBeInTheDocument();
    expect(main).toHaveAttribute("tabindex", "-1");

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "My Thesis",
    });
    expect(heading).toHaveClass("sr-only");
    expect(main.getAttribute("aria-labelledby")).toBe(heading.id);

    const skipLink = screen.getByRole("link", { name: "Skip to workspace" });
    expect(skipLink).toHaveAttribute("href", `#${main.id}`);
    expect(skipLink).toHaveClass("sr-only");
  });

  it("links ViewShellMain to a sibling ViewShellHeading via labelledBy", () => {
    render(
      <ViewShell>
        <header>
          <ViewShellHeading>Career</ViewShellHeading>
        </header>
        <ViewShellMain labelledBy>
          <p>Body</p>
        </ViewShellMain>
      </ViewShell>,
    );

    const main = screen.getByRole("main", { name: "Career" });
    const heading = screen.getByRole("heading", { level: 1, name: "Career" });
    expect(main.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("supports explicit aria-label when no heading is linked", () => {
    render(
      <ViewShell>
        <ViewShellMain label="Settings panel">
          <p>Options</p>
        </ViewShellMain>
      </ViewShell>,
    );

    const main = screen.getByRole("main", { name: "Settings panel" });
    expect(main).toHaveAttribute("aria-label", "Settings panel");
    expect(main).not.toHaveAttribute("aria-labelledby");
  });
});
