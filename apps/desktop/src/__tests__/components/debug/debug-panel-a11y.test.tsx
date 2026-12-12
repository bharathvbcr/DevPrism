import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef, useState } from "react";

import { DebugPage } from "@/components/debug/debug-page";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLogStore } from "@/lib/debug/log-store";

function DebugDrawerHarness() {
  const [open, setOpen] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const handler = () =>
      setOpen((prev) => {
        if (!prev && document.activeElement instanceof HTMLElement) {
          previousFocusRef.current = document.activeElement;
        }
        return !prev;
      });
    window.addEventListener("toggle-debug-panel", handler);
    return () => window.removeEventListener("toggle-debug-panel", handler);
  }, []);

  return (
    <div>
      <button type="button" data-testid="workspace-trigger">
        Workspace Control
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          variant="bottom-drawer"
          showCloseButton={false}
          aria-modal="true"
          className="h-[60vh]"
          onCloseAutoFocus={(event) => {
            const previous = previousFocusRef.current;
            previousFocusRef.current = null;
            if (previous?.isConnected) {
              event.preventDefault();
              previous.focus();
            }
          }}
        >
          <div className="flex h-8 shrink-0 items-center justify-between border-border border-b bg-muted/50 px-3">
            <DialogTitle className="font-medium text-xs leading-none">
              Debug Panel
            </DialogTitle>
            <DialogDescription className="sr-only">
              Inspect application logs, system information, and window
              visibility events.
            </DialogDescription>
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="xs">
                Close (Ctrl+Shift+D)
              </Button>
            </DialogClose>
          </div>
          <DebugPage />
        </DialogContent>
      </Dialog>
    </div>
  );
}

describe("Debug Panel & DebugPage Accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLogStore.getState().clear();
    useLogStore
      .getState()
      .log("info", "compiler", "Compiled main.tex successfully");
    useLogStore.getState().log("error", "editor", "Syntax warning in preamble");
  });

  it("renders DebugPage standalone with accessible Tabs, arrow-key navigation, labeled filters, and Clear logs IconButton", async () => {
    const user = userEvent.setup();
    render(<DebugPage />);

    const tablist = screen.getByRole("tablist");
    expect(tablist).toBeInTheDocument();

    const logsTab = screen.getByRole("tab", { name: "logs" });
    const systemTab = screen.getByRole("tab", { name: "system" });
    const visibilityTab = screen.getByRole("tab", { name: "visibility" });

    expect(logsTab).toHaveAttribute("aria-selected", "true");
    expect(systemTab).toHaveAttribute("aria-selected", "false");
    expect(visibilityTab).toHaveAttribute("aria-selected", "false");

    expect(screen.getByRole("tabpanel")).toBeInTheDocument();

    // Filter controls and Clear logs IconButton all have accessible names.
    const levelSelect = screen.getByRole("combobox", {
      name: "Filter logs by level",
    });
    const sourceSelect = screen.getByRole("combobox", {
      name: "Filter logs by source",
    });
    const searchInput = screen.getByRole("textbox", { name: "Search logs" });
    const clearButton = screen.getByRole("button", { name: "Clear logs" });

    expect(levelSelect).toBeInTheDocument();
    expect(sourceSelect).toBeInTheDocument();
    expect(searchInput).toBeInTheDocument();
    expect(clearButton).toHaveAttribute("type", "button");

    // Filter by search text
    await user.type(searchInput, "Compiled");
    expect(
      screen.getByText("Compiled main.tex successfully"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Syntax warning in preamble"),
    ).not.toBeInTheDocument();

    // Clear logs via IconButton
    await user.click(clearButton);
    expect(screen.getByText("No log entries")).toBeInTheDocument();

    // ArrowRight switches from logs -> system -> visibility, ArrowLeft goes back.
    logsTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(systemTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("System Information")).toBeInTheDocument();

    await user.keyboard("{ArrowRight}");
    expect(visibilityTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Visibility State")).toBeInTheDocument();

    await user.keyboard("{ArrowLeft}");
    expect(systemTab).toHaveAttribute("aria-selected", "true");
  });

  it("opens as a modal bottom-drawer dialog on toggle-debug-panel, traps focus, closes on Escape, and restores focus", async () => {
    const user = userEvent.setup();
    render(<DebugDrawerHarness />);

    const trigger = screen.getByTestId("workspace-trigger");
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    act(() => {
      window.dispatchEvent(new CustomEvent("toggle-debug-panel"));
    });

    const dialog = await screen.findByRole("dialog", { name: "Debug Panel" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("data-variant", "bottom-drawer");

    // Focus moves inside the dialog
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    // Tab stays inside the dialog
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Pressing Escape dismisses the dialog and restores focus to the prior element
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Debug Panel" }),
      ).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(trigger);
  });
});
