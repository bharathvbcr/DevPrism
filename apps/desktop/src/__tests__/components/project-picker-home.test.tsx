import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectPicker } from "@/components/project-picker";
import { resetAppVersionCacheForTesting } from "@/hooks/use-app-version";
import { isTauri } from "@/lib/runtime/is-tauri";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useProjectStore } from "@/stores/project-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";
import { getVersion } from "@tauri-apps/api/app";

vi.mock("@/lib/runtime/is-tauri", () => ({
  isTauri: vi.fn(() => false),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "list_default_projects") return [];
    return undefined;
  }),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  })),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(() => Promise.resolve(null)),
}));

describe("ProjectPicker adaptive header and empty state", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetAppVersionCacheForTesting();
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
    useProjectStore.setState({ recentProjects: [] });
    useSpacesStore.setState({
      spaces: [],
      activeSpaceId: null,
      projectSpace: {},
      pendingPickerSection: null,
    });
    useSetupFlowStore.setState({
      onboardingDeferred: true,
      onboardingComplete: false,
      wizardActive: false,
    });
    useClaudeSetupStore.setState({
      status: "not-installed",
      checkStatus: vi.fn(async () => {}),
    });
    useUvSetupStore.setState({
      status: "not-installed",
      checkStatus: vi.fn(async () => {}),
    });
    useSettingsStore.setState({
      homepageDateField: "modified",
    });
  });

  it("renders a single set of creation actions, inline Open Settings link, and clean DevPrism footer on empty home", () => {
    render(<ProjectPicker />);

    expect(
      screen.getByRole("heading", { name: "All Projects", level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByText("No projects")).toBeInTheDocument();

    // No duplicate header New / Open Folder buttons when empty
    expect(screen.getAllByRole("button", { name: "New" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Open Folder" })).toHaveLength(
      1,
    );

    // No separate setup reminder banner above empty state
    expect(
      screen.queryByText("Create your first project"),
    ).not.toBeInTheDocument();

    // Inline Open Settings button inside empty state card
    expect(
      screen.getByRole("button", { name: "Open Settings" }),
    ).toBeInTheDocument();

    // Sidebar footer never renders "DevPrism v"
    expect(screen.queryByText("DevPrism v")).not.toBeInTheDocument();
    expect(screen.getAllByText("DevPrism").length).toBeGreaterThanOrEqual(1);

    // Explicit Import ZIP and Clone Git actions + LaTeX/Typst drop hint in empty state
    expect(
      screen.getByRole("button", { name: "Import ZIP" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Clone Git" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/\.zip.*\.tex\/\.typ/i)).toBeInTheDocument();
  });

  it("opens Clone Git Repository dialog from empty state with inline validation and auto-derived project name", async () => {
    const user = userEvent.setup();
    vi.mocked(isTauri).mockReturnValue(true);

    render(<ProjectPicker />);

    await user.click(screen.getByRole("button", { name: "Clone Git" }));

    expect(
      await screen.findByRole("heading", { name: "Clone Git Repository" }),
    ).toBeInTheDocument();

    const urlInput = screen.getByLabelText("Repository URL");
    const nameInput = screen.getByLabelText("Project name");

    await user.type(
      urlInput,
      "https://github.com/bharathvbcr/neurips-paper.git",
    );
    expect(nameInput).toHaveValue("neurips-paper");

    // Invalid URL shows inline alert
    await user.clear(urlInput);
    await user.type(urlInput, "file:///etc/passwd");
    await user.click(screen.getByRole("button", { name: "Clone & Open" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Unsupported Git URL/i,
    );
  });

  it("renders Import dropdown with Import ZIP Archive and Clone Git Repository in toolbar when projects exist", async () => {
    const user = userEvent.setup();
    useProjectStore.setState({
      recentProjects: [
        {
          path: "/tmp/thesis",
          name: "Thesis",
          lastOpened: Date.now(),
        },
      ],
    });

    render(<ProjectPicker />);

    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(
      await screen.findByRole("menuitem", { name: "Import ZIP Archive" }),
    ).toBeInTheDocument();
    const cloneItem = screen.getByRole("menuitem", {
      name: "Clone Git Repository",
    });
    expect(cloneItem).toBeInTheDocument();

    await user.click(cloneItem);
    expect(
      await screen.findByRole("heading", { name: "Clone Git Repository" }),
    ).toBeInTheDocument();
  });

  it("exposes accessible search input, Cmd/Ctrl+K focus, compact sort menu, and Tauri version when projects exist", async () => {
    const user = userEvent.setup();
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(getVersion).mockResolvedValue("1.4.0");
    useProjectStore.setState({
      recentProjects: [
        {
          path: "/tmp/thesis",
          name: "Thesis",
          lastOpened: Date.now(),
        },
      ],
    });

    render(<ProjectPicker />);

    const searchInput = screen.getByRole("searchbox", {
      name: "Search projects",
    });
    expect(searchInput).toHaveAttribute("type", "search");

    // Cmd/Ctrl+K focuses search input
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(searchInput).toHaveFocus();
    });

    // Compact sort menu updates homepageDateField
    const sortMenuButton = screen.getByRole("button", {
      name: /Sort projects by date/i,
    });
    await user.click(sortMenuButton);
    await user.click(
      await screen.findByRole("menuitemradio", { name: "Created" }),
    );
    expect(useSettingsStore.getState().homepageDateField).toBe("created");

    // Resolved version appears cleanly in footer
    expect(await screen.findByText("DevPrism v1.4.0")).toBeInTheDocument();
  });

  it("opens the New space dialog with viewport clamping and a responsive two-column form layout", async () => {
    const user = userEvent.setup();
    render(<ProjectPicker />);

    await user.click(screen.getByRole("button", { name: /New space/i }));

    const dialog = await screen.findByRole("dialog", { name: "New space" });
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog.className).toContain("overflow-y-auto");
    expect(dialog.className).toContain(
      "min-[769px]:w-[min(51.25rem,calc(100vw-2rem))]",
    );

    const grid = dialog.querySelector("form > div");
    expect(grid?.className).toContain("grid-cols-1");
    expect(grid?.className).toContain("min-[769px]:grid-cols-2");

    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.getByLabelText(/Description/i)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create space" }),
    ).toBeInTheDocument();
  });
});
