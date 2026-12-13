import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectPicker } from "@/components/project-picker";
import { ProjectWizard, type CreationMode } from "@/components/project-wizard";
import * as importClient from "@/lib/project-import-client";
import { isTauri } from "@/lib/runtime/is-tauri";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useDocumentStore } from "@/stores/document-store";
import { useProjectStore } from "@/stores/project-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";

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

vi.mock("@tauri-apps/api/path", () => ({
  homeDir: vi.fn(async () => "/Users/test"),
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  mkdir: vi.fn(async () => {}),
  exists: vi.fn(async () => false),
  readFile: vi.fn(async () => new Uint8Array()),
  readTextFile: vi.fn(async () => ""),
  writeTextFile: vi.fn(async () => {}),
  stat: vi.fn(async () => ({ isDirectory: false })),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/lib/project-import-client", () => ({
  inspectZipProject: vi.fn(),
  inspectZipFromFile: vi.fn(),
  importZipProject: vi.fn(),
  importZipFromFile: vi.fn(),
  importLooseProjectPaths: vi.fn(),
  importLooseFromFiles: vi.fn(),
  cloneGitProject: vi.fn(),
  pickProjectFiles: vi.fn(),
  pickProjectFolder: vi.fn(),
  saveProjectFile: vi.fn(),
}));

describe("ProjectWizard Import mode", () => {
  const openProjectMock = vi.fn(async () => {});

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
    useProjectStore.setState({ recentProjects: [] });
    useDocumentStore.setState({ openProject: openProjectMock });
    useSpacesStore.setState({
      spaces: [],
      activeSpaceId: null,
      projectSpace: {},
      pendingPickerSection: null,
    });
    useSetupFlowStore.setState({
      onboardingDeferred: true,
      onboardingComplete: true,
      wizardActive: false,
      launchedFromOnboarding: false,
    });
    useClaudeSetupStore.setState({
      status: "not-installed",
      checkStatus: vi.fn(async () => {}),
    });
    useUvSetupStore.setState({
      status: "not-installed",
      checkStatus: vi.fn(async () => {}),
    });
  });

  it("opens ProjectWizard on the Import tab from ProjectPicker and switches between Templates, Blank, and Import", async () => {
    const user = userEvent.setup();
    render(<ProjectPicker />);

    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(
      screen.getByRole("heading", { name: "Import Archive or Files" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Clone from Git" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Detected Project" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Switch to Blank
    await user.click(screen.getByRole("button", { name: "Blank" }));
    expect(screen.getByText("What are you writing?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Blank" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Switch back to Import
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(
      screen.getByRole("heading", { name: "Import Archive or Files" }),
    ).toBeInTheDocument();
  });

  it("inspects a browser Typst .zip archive, shows Typst (.typ) and main.typ, and imports with custom name", async () => {
    const user = userEvent.setup();
    vi.mocked(importClient.inspectZipFromFile).mockResolvedValue({
      suggestedName: "typst-thesis-2026",
      format: "typst",
      entryFile: "main.typ",
      fileCount: 14,
      totalBytes: 4096,
      texCount: 0,
      typstCount: 3,
    });
    vi.mocked(importClient.importZipFromFile).mockResolvedValue({
      path: "opfs://my-thesis",
      name: "my-thesis",
    });

    const onSelectMode = vi.fn<(mode: CreationMode) => void>();
    render(
      <ProjectWizard
        mode="import"
        onBack={vi.fn()}
        onSelectMode={onSelectMode}
      />,
    );

    // Browser mode disables Git clone and explains limitation
    expect(screen.getByText("Desktop only")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Clone Repository" }),
    ).toBeDisabled();

    const zipInput = screen.getByLabelText("Choose .zip archive");
    const zipFile = new File(["PK"], "typst-thesis-2026.zip", {
      type: "application/zip",
    });
    await user.upload(zipInput, zipFile);

    expect(await screen.findByText("Typst (.typ)")).toBeInTheDocument();
    expect(screen.getByText("main.typ")).toBeInTheDocument();
    expect(screen.getByText("14 files")).toBeInTheDocument();

    const nameInput = screen.getByLabelText("Project name");
    expect(nameInput).toHaveValue("typst-thesis-2026");
    await user.clear(nameInput);
    await user.type(nameInput, "my-thesis");

    await user.click(screen.getByRole("button", { name: "Import Project" }));

    await waitFor(() => {
      expect(importClient.importZipFromFile).toHaveBeenCalledWith(
        zipFile,
        "my-thesis",
      );
      expect(openProjectMock).toHaveBeenCalledWith("opfs://my-thesis");
    });
  });

  it("inspects an Overleaf LaTeX .zip on desktop and imports with custom name", async () => {
    const user = userEvent.setup();
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(importClient.pickProjectFiles).mockResolvedValue([
      "/tmp/overleaf-paper.zip",
    ]);
    vi.mocked(importClient.inspectZipProject).mockResolvedValue({
      suggestedName: "overleaf-paper",
      format: "latex",
      entryFile: "main.tex",
      fileCount: 6,
      totalBytes: 2048,
      texCount: 2,
      typstCount: 0,
    });
    vi.mocked(importClient.importZipProject).mockResolvedValue({
      path: "/Users/test/Documents/DevPrism/neurips-2026",
      name: "neurips-2026",
    });

    render(<ProjectWizard mode="import" onBack={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Choose .zip File" }));

    expect(await screen.findByText("LaTeX (.tex)")).toBeInTheDocument();
    expect(screen.getByText("main.tex")).toBeInTheDocument();
    expect(screen.getByText("6 files")).toBeInTheDocument();

    const nameInput = screen.getByLabelText("Project name");
    await user.clear(nameInput);
    await user.type(nameInput, "neurips-2026");

    await user.click(screen.getByRole("button", { name: "Import Project" }));

    await waitFor(() => {
      expect(importClient.importZipProject).toHaveBeenCalledWith(
        "/tmp/overleaf-paper.zip",
        "neurips-2026",
      );
      expect(openProjectMock).toHaveBeenCalledWith(
        "/Users/test/Documents/DevPrism/neurips-2026",
      );
    });
  });

  it("clones a Git repository on desktop and surfaces inline errors for invalid URLs", async () => {
    const user = userEvent.setup();
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(importClient.cloneGitProject).mockResolvedValue({
      path: "/Users/test/Documents/DevPrism/paper",
      name: "paper",
    });

    render(<ProjectWizard mode="import" onBack={vi.fn()} />);

    const urlInput = screen.getByLabelText("Repository URL");
    await user.type(urlInput, "file:///tmp/evil");
    await user.click(screen.getByRole("button", { name: "Clone Repository" }));

    expect(
      await screen.findByText(/Unsupported Git URL scheme/i),
    ).toBeInTheDocument();
    expect(importClient.cloneGitProject).not.toHaveBeenCalled();

    await user.clear(urlInput);
    await user.type(urlInput, "https://github.com/org/paper.git");
    await user.type(screen.getByLabelText(/Branch/i), "main");

    await user.click(screen.getByRole("button", { name: "Clone and Open" }));

    await waitFor(() => {
      expect(importClient.cloneGitProject).toHaveBeenCalledWith({
        url: "https://github.com/org/paper.git",
        branch: "main",
        projectName: "paper",
      });
      expect(openProjectMock).toHaveBeenCalledWith(
        "/Users/test/Documents/DevPrism/paper",
      );
    });
  });
});
