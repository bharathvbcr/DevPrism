import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ProjectCreationForm } from "@/components/project-creation-form";
import { ProjectWizard } from "@/components/project-wizard";
import { TemplatePreview } from "@/components/template-gallery/template-preview";
import type { UseProjectCreationFormResult } from "@/hooks/use-project-creation-form";
import { isTauri } from "@/lib/runtime/is-tauri";
import { createTemplateProject } from "@/lib/project-create";
import {
  formatNewProjectSetupToast,
  setupNewProjectInSpace,
} from "@/lib/space-project";
import { useProjectStore } from "@/stores/project-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useTemplateStore } from "@/stores/template-store";
import { useSettingsStore } from "@/stores/settings-store";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@tauri-apps/api/path", () => ({
  homeDir: vi.fn(() => Promise.resolve("/home/tester")),
  join: vi.fn((...parts: string[]) => Promise.resolve(parts.join("/"))),
}));

vi.mock("@/lib/project-create", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-create")>();
  return {
    ...actual,
    createTemplateProject: vi.fn(),
  };
});

vi.mock("@/lib/space-project", () => ({
  setupNewProjectInSpace: vi.fn(async () => ({
    spaceName: null,
    skillsInstalled: 0,
    masterFile: null,
  })),
  formatNewProjectSetupToast: vi.fn((_setup: unknown, label: string) => label),
}));

vi.mock("@/components/wizard-setup-checklist", () => ({
  WizardSetupChecklist: () => (
    <div data-testid="setup-checklist">Checklist</div>
  ),
}));

function makeFormStub(
  overrides: Partial<UseProjectCreationFormResult> = {},
): UseProjectCreationFormResult {
  return {
    purpose: "",
    setPurpose: vi.fn(),
    attachments: ["/docs/notes.pdf"],
    projectFolder: "/projects",
    projectName: "my-paper",
    projectNameError: "",
    isCreating: false,
    createError: null,
    setCreateError: vi.fn(),
    isDragOver: false,
    refFilesOpen: true,
    setRefFilesOpen: vi.fn(),
    locationOpen: true,
    setLocationOpen: vi.fn(),
    nameSuggesting: false,
    browserPreview: false,
    storageMode: "opfs",
    linkedFolder: null,
    handleStorageModeChange: vi.fn(),
    canCreate: true,
    projectNameRef: { current: null },
    textareaRef: { current: null },
    handleProjectNameChange: vi.fn(),
    handleProjectNameBlur: vi.fn(),
    handleChooseFolder: vi.fn(async () => {}),
    handleAddAttachments: vi.fn(async () => {}),
    handleRemoveAttachment: vi.fn(),
    handleCreate: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("ProjectCreationForm", () => {
  it("labels the name and purpose fields and links the name error", () => {
    const form = makeFormStub({ projectNameError: "Name is required" });
    render(
      <ProjectCreationForm
        form={form}
        variant="pane"
        namePlaceholder="e.g., conference-paper"
        idPrefix="template-preview"
      />,
    );

    const nameInput = screen.getByLabelText(/Project name/i);
    expect(nameInput).toHaveAttribute("placeholder", "e.g., conference-paper");
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    const describedBy = nameInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")).toHaveTextContent(
      "Name is required",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Name is required");
    expect(screen.getByLabelText(/What are you writing\?/i).tagName).toBe(
      "TEXTAREA",
    );
  });

  it("renders accessible panel attributes and explicit button types in page variant", () => {
    const form = makeFormStub();
    const { container } = render(
      <ProjectCreationForm
        form={form}
        variant="page"
        namePlaceholder="e.g., flashvid-paper"
        idPrefix="wizard"
        checklist={<div data-testid="page-checklist">Checklist</div>}
      />,
    );

    const refToggle = screen.getByRole("button", { name: /Reference files/i });
    expect(refToggle).toHaveAttribute("type", "button");
    expect(refToggle).toHaveAttribute("aria-expanded", "true");
    expect(refToggle).toHaveAttribute("aria-controls", "wizard-reffiles-panel");
    expect(
      container.querySelector("#wizard-reffiles-panel"),
    ).toBeInTheDocument();

    const locToggle = screen.getByRole("button", { name: /Project location/i });
    expect(locToggle).toHaveAttribute("type", "button");
    expect(locToggle).toHaveAttribute("aria-expanded", "true");
    expect(locToggle).toHaveAttribute("aria-controls", "wizard-location-panel");
    expect(
      container.querySelector("#wizard-location-panel"),
    ).toBeInTheDocument();

    const removeBtn = screen.getByRole("button", {
      name: "Remove notes.pdf",
    });
    expect(removeBtn).toHaveAttribute("type", "button");

    const browseBtn = screen.getByRole("button", { name: /browse files/i });
    expect(browseBtn).toHaveAttribute("type", "button");

    const changeFolderBtn = screen.getByRole("button", { name: "Change" });
    expect(changeFolderBtn).toHaveAttribute("type", "button");

    const submitBtn = screen.getByRole("button", { name: "Create Project" });
    expect(submitBtn).toHaveAttribute("type", "button");
    expect(screen.getByTestId("page-checklist")).toBeInTheDocument();
  });

  it("renders pane layout with sticky footer and accessible controls in pane variant", () => {
    const form = makeFormStub({ createError: "Failed to write" });
    const { container } = render(
      <ProjectCreationForm
        form={form}
        variant="pane"
        namePlaceholder="e.g., conference-paper"
        idPrefix="template-preview"
        checklist={<div data-testid="pane-checklist">Checklist</div>}
      />,
    );

    const paneRoot = container.firstElementChild as HTMLElement;
    expect(paneRoot.className).toContain("w-[23rem]");

    const refToggle = screen.getByRole("button", { name: /Reference files/i });
    expect(refToggle).toHaveAttribute("aria-expanded", "true");
    expect(refToggle).toHaveAttribute(
      "aria-controls",
      "template-preview-reffiles-panel",
    );
    expect(
      container.querySelector("#template-preview-reffiles-panel"),
    ).toBeInTheDocument();

    const locToggle = screen.getByRole("button", { name: /Project location/i });
    expect(locToggle).toHaveAttribute("aria-expanded", "true");
    expect(locToggle).toHaveAttribute(
      "aria-controls",
      "template-preview-location-panel",
    );
    expect(
      container.querySelector("#template-preview-location-panel"),
    ).toBeInTheDocument();

    const removeBtn = screen.getByRole("button", {
      name: "Remove notes.pdf",
    });
    expect(removeBtn).toHaveAttribute("type", "button");
    fireEvent.click(removeBtn);
    expect(form.handleRemoveAttachment).toHaveBeenCalledWith("/docs/notes.pdf");

    const dropzoneBtn = screen.getByRole("button", { name: /browse files/i });
    expect(dropzoneBtn).toHaveAttribute("type", "button");
    fireEvent.click(dropzoneBtn);
    expect(form.handleAddAttachments).toHaveBeenCalledTimes(1);

    expect(screen.getByText("Failed to write")).toBeInTheDocument();
    expect(screen.getByTestId("pane-checklist")).toBeInTheDocument();
  });
});

describe("ProjectWizard and TemplatePreview host integration", () => {
  const openProject = vi.fn(async () => {});
  const addRecentProject = vi.fn();
  const setLastProjectFolder = vi.fn();
  const completeOnboarding = vi.fn();
  const closePreview = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
    vi.mocked(createTemplateProject).mockResolvedValue({
      projectPath: "/projects/demo",
      mainTexPath: "/projects/demo/main.tex",
      referenceFiles: [],
    });
    vi.mocked(setupNewProjectInSpace).mockResolvedValue({
      spaceName: null,
      skillsInstalled: 0,
      masterFile: null,
    });
    vi.mocked(formatNewProjectSetupToast).mockImplementation(
      (_setup, label) => label,
    );

    useSettingsStore.setState({ aiNaming: false });
    useProjectStore.setState({
      lastProjectFolder: "/projects",
      addRecentProject,
      setLastProjectFolder,
    });
    useDocumentStore.setState({ openProject });
    useSetupFlowStore.setState({
      launchedFromOnboarding: false,
      completeOnboarding,
    });
    useTemplateStore.setState({
      previewTemplateId: null,
      closePreview,
    });
  });

  it("ProjectWizard scratch mode submits with mainTexPath and shows 'Project created'", async () => {
    render(<ProjectWizard mode="scratch" onBack={vi.fn()} />);

    const nameInput = screen.getByPlaceholderText("e.g., flashvid-paper");
    fireEvent.change(nameInput, { target: { value: "demo" } });

    const submit = screen.getByRole("button", { name: "Create Project" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);

    await waitFor(() => {
      expect(setupNewProjectInSpace).toHaveBeenCalledWith("/projects/demo", {
        mainTexPath: "/projects/demo/main.tex",
      });
    });
    expect(toast.success).toHaveBeenCalledWith("Project created");
  });

  it("TemplatePreview renders in browser mode, omits mainTexPath, shows Created toast, and calls closePreview", async () => {
    useTemplateStore.setState({
      previewTemplateId: "blank",
      closePreview,
    });

    render(<TemplatePreview />);

    const nameInput = await screen.findByPlaceholderText(
      "e.g., conference-paper",
    );
    fireEvent.change(nameInput, { target: { value: "demo" } });

    const submit = screen.getByRole("button", { name: "Create Project" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);

    await waitFor(() => {
      expect(setupNewProjectInSpace).toHaveBeenCalledWith("/projects/demo");
    });
    expect(vi.mocked(setupNewProjectInSpace).mock.calls[0]).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith('Created "demo"');
    expect(closePreview).toHaveBeenCalledTimes(1);
  });

  it("shows the browser storage selector instead of the folder picker in browser preview", () => {
    const form = makeFormStub({
      browserPreview: true,
      projectFolder: "opfs://",
    });
    render(
      <ProjectCreationForm
        form={form}
        variant="page"
        namePlaceholder="e.g., conference-paper"
        idPrefix="project-wizard"
      />,
    );

    expect(screen.getByText(/In-browser storage/i)).toBeInTheDocument();
    expect(screen.queryByText("Project location")).toBeNull();
  });

  it("shows the desktop project location picker outside browser preview", () => {
    render(
      <ProjectCreationForm
        form={makeFormStub()}
        variant="page"
        namePlaceholder="e.g., conference-paper"
        idPrefix="project-wizard"
      />,
    );

    expect(screen.getByText("Project location")).toBeInTheDocument();
    expect(screen.queryByText(/In-browser storage/i)).toBeNull();
  });
});
