import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: vi.fn(async () => {}),
    setTheme: vi.fn(async () => {}),
  }),
}));

vi.mock("@/components/project-picker", () => ({
  ProjectPicker: () => (
    <button type="button" data-testid="trigger-btn">
      Open Project
    </button>
  ),
}));

vi.mock("@/components/environment-onboarding", () => ({
  EnvironmentOnboarding: () => null,
}));

vi.mock("@/components/browser-preview-banner", () => ({
  BrowserPreviewBanner: () => null,
}));

vi.mock("@/components/ollama-pull-banner", () => ({
  OllamaPullBanner: () => null,
}));

vi.mock("@/components/ui/sonner", () => ({
  Toaster: () => null,
}));

vi.mock("@/components/workspace/track-changes-pdf-dialog", () => ({
  TrackChangesPdfDialog: () => null,
}));

import { App } from "@/App";
import { DebugPage } from "@/components/debug/debug-page";
import { useDocumentStore } from "@/stores/document-store";
import { useCareerStore } from "@/stores/career-store";

describe("DebugPage accessibility", () => {
  it("exposes tablist, tab, tabpanel ARIA roles and supports arrow/Home/End keyboard navigation", () => {
    render(<DebugPage />);

    const tablist = screen.getByRole("tablist", { name: "Debug sections" });
    expect(tablist).toBeInTheDocument();

    const logsTab = screen.getByRole("tab", { name: /logs/i });
    const systemTab = screen.getByRole("tab", { name: /system/i });
    const visibilityTab = screen.getByRole("tab", { name: /visibility/i });

    expect(logsTab).toHaveAttribute("aria-selected", "true");
    expect(logsTab).toHaveAttribute("tabindex", "0");
    expect(logsTab).toHaveAttribute("aria-controls", "debug-tabpanel-logs");
    expect(logsTab.className).toContain("focus-visible:ring-2");

    expect(systemTab).toHaveAttribute("aria-selected", "false");
    expect(systemTab).toHaveAttribute("tabindex", "-1");
    expect(visibilityTab).toHaveAttribute("aria-selected", "false");
    expect(visibilityTab).toHaveAttribute("tabindex", "-1");

    const panel = screen.getByRole("tabpanel");
    expect(panel).toHaveAttribute("id", "debug-tabpanel-logs");
    expect(panel).toHaveAttribute("aria-labelledby", "debug-tab-logs");

    // ArrowRight moves to System tab
    logsTab.focus();
    fireEvent.keyDown(logsTab, { key: "ArrowRight" });
    expect(systemTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(systemTab);
    expect(screen.getByRole("tabpanel")).toHaveAttribute(
      "aria-labelledby",
      "debug-tab-system",
    );

    // End moves to Visibility tab
    fireEvent.keyDown(systemTab, { key: "End" });
    expect(visibilityTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(visibilityTab);

    // ArrowRight wraps to Logs tab
    fireEvent.keyDown(visibilityTab, { key: "ArrowRight" });
    expect(logsTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(logsTab);

    // ArrowLeft wraps to Visibility tab
    fireEvent.keyDown(logsTab, { key: "ArrowLeft" });
    expect(visibilityTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(visibilityTab);

    // Home moves back to Logs tab
    fireEvent.keyDown(visibilityTab, { key: "Home" });
    expect(logsTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(logsTab);
  });

  it("provides accessible names for log filters, search input, and Clear logs button", () => {
    render(<DebugPage />);

    expect(
      screen.getByRole("combobox", { name: "Filter by log level" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Filter by log source" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("textbox", { name: "Search logs" }),
    ).toBeInTheDocument();

    const clearBtn = screen.getByRole("button", { name: "Clear logs" });
    expect(clearBtn).toBeInTheDocument();
    expect(clearBtn.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });
});

describe("App Debug Panel dialog accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDocumentStore.setState({ projectRoot: null });
    useCareerStore.setState({ careerOpen: false });
  });

  it("exposes dialog semantics, traps Tab focus, closes on Escape, and restores trigger focus", async () => {
    render(<App />);

    const trigger = screen.getByTestId("trigger-btn");
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    act(() => {
      window.dispatchEvent(new Event("toggle-debug-panel"));
    });

    const dialog = await screen.findByRole("dialog", { name: "Debug Panel" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-labelledby", "debug-panel-title");
    expect(document.activeElement).toBe(dialog);

    const closeBtn = screen.getByRole("button", {
      name: "Close (Ctrl+Shift+D)",
    });
    expect(closeBtn.className).toContain("focus-visible:ring-2");
    expect(closeBtn.className).toContain("focus-visible:ring-ring/50");

    // Wait for lazy DebugPage to mount
    const clearBtn = await screen.findByRole("button", { name: "Clear logs" });

    // Tab from dialog moves focus to first focusable element (Close button)
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first focusable element wraps to last focusable element (Clear logs)
    fireEvent.keyDown(closeBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(clearBtn);

    // Tab from last focusable element wraps back to first focusable element (Close button)
    fireEvent.keyDown(clearBtn, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);

    // Escape closes the dialog and restores focus to trigger
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Debug Panel" }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });
});
