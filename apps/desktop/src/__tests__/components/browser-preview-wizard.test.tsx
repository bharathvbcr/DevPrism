import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockHomeDir = vi.fn();
const mockGetCurrentWebview = vi.fn();
const mockPickProjectFolder = vi.fn();
const mockPickProjectFiles = vi.fn();
const mockCreateTemplateProject = vi.fn();

vi.mock("@/lib/runtime/is-tauri", () => ({
  isTauri: vi.fn(() => false),
}));

vi.mock("@tauri-apps/api/path", () => ({
  homeDir: () => mockHomeDir(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => mockGetCurrentWebview(),
}));

vi.mock("@/lib/platform-dialog", () => ({
  pickProjectFolder: (opts: unknown) => mockPickProjectFolder(opts),
  pickProjectFiles: (opts: unknown) => mockPickProjectFiles(opts),
}));

vi.mock("@/lib/project-create", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-create")>();
  return {
    ...actual,
    createTemplateProject: (args: unknown) => mockCreateTemplateProject(args),
  };
});

vi.mock("@/lib/space-project", () => ({
  setupNewProjectInSpace: vi.fn().mockResolvedValue({
    spaceName: null,
    skillsInstalled: 0,
    masterFile: null,
  }),
  formatNewProjectSetupToast: (_setup: unknown, label: string) => label,
}));

vi.mock("@/lib/browser-project/fsa-persistence", () => ({
  getPersistedFsaFolderName: vi.fn().mockResolvedValue("MyLocalPapers"),
  displayProjectPathLabel: (path: string) => path,
}));

vi.mock("@/components/wizard-setup-checklist", () => ({
  WizardSetupChecklist: () => null,
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  getMupdfClient: () => ({
    openDocument: vi.fn().mockRejectedValue(new Error("no preview in test")),
    closeDocument: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { ProjectWizard } from "@/components/project-wizard";
import { TemplatePreview } from "@/components/template-gallery/template-preview";
import { useProjectStore } from "@/stores/project-store";
import { useTemplateStore } from "@/stores/template-store";
import { useDocumentStore } from "@/stores/document-store";

describe("Browser preview project wizards", () => {
  const originalTauriInternals = (
    window as Window & { __TAURI_INTERNALS__?: unknown }
  ).__TAURI_INTERNALS__;

  beforeEach(() => {
    vi.clearAllMocks();
    delete (window as Window & { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    useProjectStore.setState({ lastProjectFolder: null, recentProjects: [] });
    useTemplateStore.setState({ previewTemplateId: null });
    vi.spyOn(useDocumentStore.getState(), "openProject").mockResolvedValue();
  });

  afterEach(() => {
    if (originalTauriInternals === undefined) {
      delete (window as Window & { __TAURI_INTERNALS__?: unknown })
        .__TAURI_INTERNALS__;
    } else {
      (
        window as Window & { __TAURI_INTERNALS__?: unknown }
      ).__TAURI_INTERNALS__ = originalTauriInternals;
    }
  });

  it("defaults ScratchForm to in-browser OPFS storage and enables Create Project once named", async () => {
    mockCreateTemplateProject.mockResolvedValue({
      projectPath: "opfs://my-test-paper",
      mainTexPath: "opfs://my-test-paper/main.tex",
      referenceFiles: [],
    });

    render(<ProjectWizard mode="scratch" onBack={vi.fn()} />);

    expect(mockHomeDir).not.toHaveBeenCalled();
    expect(mockGetCurrentWebview).not.toHaveBeenCalled();
    expect(screen.getByText("In-browser storage")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Link folder" })).toBeTruthy();

    const createBtn = screen.getByRole("button", { name: "Create Project" });
    expect((createBtn as HTMLButtonElement).disabled).toBe(true);

    const nameInput = screen.getByPlaceholderText("e.g., flashvid-paper");
    fireEvent.change(nameInput, { target: { value: "my-test-paper" } });

    await waitFor(() => {
      expect((createBtn as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(mockCreateTemplateProject).toHaveBeenCalledWith(
        expect.objectContaining({
          projectFolder: "opfs://",
          projectName: "my-test-paper",
        }),
      );
    });
  });

  it("allows switching ScratchForm from OPFS to a linked FSA folder", async () => {
    mockPickProjectFolder.mockResolvedValue("fsa://folder-123");

    render(<ProjectWizard mode="scratch" onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Link folder" }));

    await waitFor(() => {
      expect(mockPickProjectFolder).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Linked folder")).toBeTruthy();
    });
  });

  it("renders TemplatePreview in browser mode without calling getCurrentWebview or homeDir", async () => {
    useTemplateStore.setState({ previewTemplateId: "blank" });

    render(<TemplatePreview />);

    expect(mockHomeDir).not.toHaveBeenCalled();
    expect(mockGetCurrentWebview).not.toHaveBeenCalled();
    expect(screen.getByText("In-browser storage")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Link folder" })).toBeTruthy();

    const createBtn = screen.getByRole("button", { name: "Create Project" });
    const nameInput = screen.getByPlaceholderText("e.g., conference-paper");
    fireEvent.change(nameInput, { target: { value: "template-paper" } });

    await waitFor(() => {
      expect((createBtn as HTMLButtonElement).disabled).toBe(false);
    });
  });
});
