import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserPreviewBanner } from "@/components/browser-preview-banner";
import { SetupReminderBanner } from "@/components/setup-reminder-banner";
import { ProjectPicker } from "@/components/project-picker";
import { isTauri } from "@/lib/runtime/is-tauri";
import { getVersion } from "@tauri-apps/api/app";
import { useProjectStore } from "@/stores/project-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { useSettingsStore } from "@/stores/settings-store";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(() => Promise.resolve(() => {})),
  })),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "check_claude_status") {
      return {
        installed: true,
        authenticated: true,
        binary_path: "/usr/bin/claude",
        version: "1.0.0",
        provider_kind: "claude-code",
        account_email: "test@example.com",
        provider_model: "claude-3-5-sonnet",
        provider_base_url: null,
        claude_provider_configured: true,
        missing_git: false,
      };
    }
    if (cmd === "check_uv_status") {
      return { installed: true, version: "0.4.0", binary_path: "/usr/bin/uv" };
    }
    if (cmd === "list_default_projects") return [];
    return undefined;
  }),
}));

describe("BrowserPreviewBanner", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(isTauri).mockReturnValue(false);
  });

  it("renders a single dismiss icon button and hides immediately when clicked", () => {
    const { unmount } = render(<BrowserPreviewBanner />);

    expect(screen.getByText("Browser preview mode")).toBeInTheDocument();
    const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" });
    expect(dismissButtons).toHaveLength(1);

    fireEvent.click(dismissButtons[0]);

    expect(screen.queryByText("Browser preview mode")).not.toBeInTheDocument();
    expect(
      sessionStorage.getItem("devprism-browser-preview-banner-dismissed"),
    ).toBe("1");

    // Stays hidden on remount in the same session.
    unmount();
    render(<BrowserPreviewBanner />);
    expect(screen.queryByText("Browser preview mode")).not.toBeInTheDocument();
  });

  it("handles restricted sessionStorage without throwing", () => {
    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });

    try {
      render(<BrowserPreviewBanner />);
      expect(screen.getByText("Browser preview mode")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(
        screen.queryByText("Browser preview mode"),
      ).not.toBeInTheDocument();
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});

describe("SetupReminderBanner", () => {
  beforeEach(() => {
    localStorage.clear();
    useProjectStore.setState({ recentProjects: [] });
    useSetupFlowStore.setState({
      onboardingComplete: false,
      onboardingDeferred: true,
      wizardActive: false,
    });
    useClaudeSetupStore.setState({ status: "not-installed" });
    useUvSetupStore.setState({ status: "not-installed" });
    useSettingsStore.setState({ nativeAgentEnabled: false });
  });

  it("shows only Open Settings and close button when onboarding is deferred with no projects", () => {
    const onOpenSettings = vi.fn();
    render(<SetupReminderBanner onOpenSettings={onOpenSettings} />);

    expect(screen.getByText("Finish environment setup")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open Settings" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /New project/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe("ProjectPicker home layout and version footer", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(getVersion).mockClear();
    vi.mocked(getVersion).mockResolvedValue("1.4.0");
    useProjectStore.setState({ recentProjects: [] });
    useSetupFlowStore.setState({
      onboardingComplete: false,
      onboardingDeferred: true,
      wizardActive: false,
    });
    useClaudeSetupStore.setState({ status: "ready" });
    useUvSetupStore.setState({ status: "ready" });
    useSpacesStore.setState({
      spaces: [],
      activeSpaceId: null,
      projectSpace: {},
      pendingPickerSection: null,
    });
  });

  it("hides header actions and search toolbar when no projects exist and renders DevPrism without trailing v outside Tauri", () => {
    vi.mocked(isTauri).mockReturnValue(false);

    render(<ProjectPicker />);

    expect(
      screen.getByRole("heading", { name: "All Projects" }),
    ).toBeInTheDocument();

    // Only one New and one Open Folder button (inside the empty-state card),
    // plus one Open Settings button in SetupReminderBanner.
    expect(screen.getAllByRole("button", { name: "New" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Open Folder" })).toHaveLength(
      1,
    );
    expect(
      screen.getAllByRole("button", { name: "Open Settings" }),
    ).toHaveLength(1);

    // Search and date toolbar are hidden when recentProjects is empty.
    expect(
      screen.queryByRole("searchbox", { name: "Search projects" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "Date shown on project cards" }),
    ).not.toBeInTheDocument();

    // Outside Tauri, getVersion is not called and footer displays "DevPrism" without "v".
    expect(getVersion).not.toHaveBeenCalled();
    expect(screen.getAllByText("DevPrism")).toHaveLength(2);
    expect(screen.queryByText(/DevPrism v/)).not.toBeInTheDocument();
  });

  it("shows header actions and labeled search toolbar when projects exist, supports Cmd/Ctrl+K, and shows version in Tauri", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    useProjectStore.setState({
      recentProjects: [
        {
          path: "/projects/paper-one",
          name: "Paper One",
          lastOpened: Date.now(),
        },
      ],
    });

    render(<ProjectPicker />);

    expect(
      screen.getByRole("heading", { name: "All Projects" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Folder" })).toBeVisible();
    expect(screen.getByRole("button", { name: "New" })).toBeVisible();

    const searchInput = screen.getByRole("searchbox", {
      name: "Search projects",
    });
    expect(searchInput).toHaveAttribute("type", "search");
    expect(
      screen.getByRole("group", { name: "Date shown on project cards" }),
    ).toBeInTheDocument();

    // Cmd/Ctrl+K focuses the search input.
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        cb(0);
        return 0;
      });
    try {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(document.activeElement).toBe(searchInput);
    } finally {
      rafSpy.mockRestore();
    }

    await waitFor(() => {
      expect(screen.getByText("DevPrism v1.4.0")).toBeInTheDocument();
    });
  });
});
