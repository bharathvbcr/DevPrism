import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ClosableTabItem } from "@/components/ui/closable-tab-item";

describe("ClosableTabItem", () => {
  it("renders a role=tab button with a sibling 24x24px close button and no nested interactive elements", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const wrapperRef = createRef<HTMLDivElement>();

    render(
      <div role="tablist" aria-label="Test tabs">
        <ClosableTabItem
          ref={wrapperRef}
          isActive
          closeLabel="Close main.tex"
          onClose={onClose}
          data-tab-id="main"
          triggerProps={{ onClick: onSelect }}
        >
          <span>main.tex</span>
        </ClosableTabItem>
      </div>,
    );

    expect(wrapperRef.current).toBeInstanceOf(HTMLDivElement);
    expect(wrapperRef.current).toHaveAttribute("data-tab-id", "main");

    const tab = screen.getByRole("tab", { name: "main.tex" });
    expect(tab.tagName).toBe("BUTTON");
    expect(tab).toHaveAttribute("aria-selected", "true");

    const closeBtn = screen.getByRole("button", { name: "Close main.tex" });
    expect(tab.contains(closeBtn)).toBe(false);
    expect(tab.querySelector("button, a, input, [tabindex]")).toBeNull();

    // WCAG 2.2 SC 2.5.8 minimum 24x24px target size classes
    expect(closeBtn.className).toContain("size-6");
    expect(closeBtn.className).toContain("min-h-6");
    expect(closeBtn.className).toContain("min-w-6");

    fireEvent.click(tab);
    expect(onSelect).toHaveBeenCalledTimes(1);

    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("omits the close button when closable is false", () => {
    render(
      <div role="tablist" aria-label="Test tabs">
        <ClosableTabItem
          isActive
          closable={false}
          closeLabel="Close only tab"
          onClose={vi.fn()}
        >
          <span>Only tab</span>
        </ClosableTabItem>
      </div>,
    );

    expect(screen.getByRole("tab", { name: "Only tab" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close only tab" })).toBeNull();
  });

  it("renders closeSlotIndicator alongside an absolute inset-0 close button", () => {
    render(
      <div role="tablist" aria-label="Test tabs">
        <ClosableTabItem
          isActive
          closeLabel="Close draft.tex"
          onClose={vi.fn()}
          closeSlotIndicator={
            <span data-testid="dirty-dot" aria-hidden="true" />
          }
        >
          <span>draft.tex</span>
        </ClosableTabItem>
      </div>,
    );

    expect(screen.getByTestId("dirty-dot")).toBeInTheDocument();
    const closeBtn = screen.getByRole("button", { name: "Close draft.tex" });
    expect(closeBtn.className).toContain("absolute");
    expect(closeBtn.className).toContain("inset-0");
  });
});
