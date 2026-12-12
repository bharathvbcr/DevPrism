import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TrashIcon } from "lucide-react";

import { IconButton } from "@/components/ui/icon-button";

describe("IconButton", () => {
  it("renders a button with default type='button', aria-label, title, and focus-visible ring classes", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(
      <IconButton label="Clear logs" onClick={onClick}>
        <TrashIcon className="size-3.5" />
      </IconButton>,
    );

    const button = screen.getByRole("button", { name: "Clear logs" });
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveAttribute("aria-label", "Clear logs");
    expect(button).toHaveAttribute("title", "Clear logs");
    expect(button.className).toContain("focus-visible:ring-[3px]");

    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("allows overriding title while keeping label bound to aria-label", () => {
    render(
      <IconButton label="Dismiss AI summary" title="Dismiss">
        <TrashIcon className="size-3.5" />
      </IconButton>,
    );

    const button = screen.getByRole("button", { name: "Dismiss AI summary" });
    expect(button).toHaveAttribute("title", "Dismiss");
  });

  it("enforces required label prop at compile time", () => {
    // @ts-expect-error IconButton requires a `label` prop for accessible naming.
    const invalidElement = <IconButton />;
    expect(invalidElement).toBeDefined();
  });
});
