import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { toast } from "sonner";
import { isTauri } from "@/lib/runtime/is-tauri";
import { pickProjectFiles, pickProjectFolder } from "@/lib/platform-dialog";
import {
  collectBrowserDropFiles,
  hasBrowserFileDrag,
} from "@/lib/browser-project/drag-drop";
import { stageBrowserFile } from "@/lib/browser-project/attachment-staging";
import {
  createTemplateProject,
  ProjectFolderExistsError,
} from "@/lib/project-create";
import {
  formatNewProjectSetupToast,
  setupNewProjectInSpace,
} from "@/lib/space-project";
import { canUseAiAssist, suggestProjectName } from "@/lib/ai-assist";
import { useProjectStore } from "@/stores/project-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useProjectCreationForm } from "@/hooks/use-project-creation-form";
import type { TemplateDefinition } from "@/lib/template-registry";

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

vi.mock("@/lib/platform-dialog", () => ({
  pickProjectFolder: vi.fn(),
  pickProjectFiles: vi.fn(),
}));

vi.mock("@/lib/browser-project/drag-drop", () => ({
  hasBrowserFileDrag: vi.fn(() => false),
  collectBrowserDropFiles: vi.fn(async () => []),
}));

vi.mock("@/lib/browser-project/attachment-staging", () => ({
  stageBrowserFile: vi.fn((file: File) => `browser-file://${file.name}`),
  isStagedBrowserFilePath: vi.fn((p: string) =>
    p.startsWith("browser-file://"),
  ),
  stagedBrowserFileName: vi.fn((p: string) => p.replace("browser-file://", "")),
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

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: vi.fn(() => true),
  suggestProjectName: vi.fn(async () => "ai-suggested-paper"),
}));

function makeTemplate(id = "blank"): TemplateDefinition {
  return {
    id,
    name: id === "blank" ? "Blank" : "Conference Paper",
    description: "Template description",
    documentClass: "article",
    mainFileName: "main.tex",
    hasBibliography: false,
    packages: [],
    content: "\\documentclass{article}\n\\begin{document}\n\\end{document}",
  } as unknown as TemplateDefinition;
}

describe("useProjectCreationForm", () => {
  const addRecentProject = vi.fn();
  const setLastProjectFolder = vi.fn();
  const openProject = vi.fn(async () => {});
  const completeOnboarding = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(canUseAiAssist).mockReturnValue(true);
    vi.mocked(suggestProjectName).mockResolvedValue("ai-suggested-paper");
    vi.mocked(hasBrowserFileDrag).mockReturnValue(false);
    vi.mocked(collectBrowserDropFiles).mockResolvedValue([]);
    vi.mocked(createTemplateProject).mockResolvedValue({
      projectPath: "/projects/my-paper",
      mainTexPath: "/projects/my-paper/main.tex",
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

    useSettingsStore.setState({ aiNaming: true });
    useProjectStore.setState({
      lastProjectFolder: "/projects",
      addRecentProject,
      setLastProjectFolder,
    });
    useDocumentStore.setState({
      openProject,
    });
    useSetupFlowStore.setState({
      completeOnboarding,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("submits scratch path with mainTexPath, shows 'Project created', and completes onboarding after openProject", async () => {
    const callOrder: string[] = [];
    openProject.mockImplementation(async () => {
      callOrder.push("openProject");
    });
    completeOnboarding.mockImplementation(() => {
      callOrder.push("completeOnboarding");
    });

    const { result } = renderHook(() =>
      useProjectCreationForm({
        template: makeTemplate("blank"),
        applySpaceCompileProfile: true,
        formatSuccessLabel: () => "Project created",
      }),
    );

    await waitFor(() => {
      expect(result.current.projectFolder).toBe("/projects");
    });

    act(() => {
      result.current.handleProjectNameChange("  my-paper  ");
    });

    await act(async () => {
      await result.current.handleCreate();
    });

    expect(createTemplateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectFolder: "/projects",
        projectName: "my-paper",
      }),
    );
    expect(setupNewProjectInSpace).toHaveBeenCalledWith("/projects/my-paper", {
      mainTexPath: "/projects/my-paper/main.tex",
    });
    expect(addRecentProject).toHaveBeenCalledWith("/projects/my-paper");
    expect(callOrder).toEqual(["openProject", "completeOnboarding"]);
    expect(toast.success).toHaveBeenCalledWith("Project created");
  });

  it("submits template path omitting mainTexPath, formats Created toast, and calls onCreated", async () => {
    const onCreated = vi.fn();

    const { result } = renderHook(() =>
      useProjectCreationForm({
        template: makeTemplate("neurips"),
        applySpaceCompileProfile: false,
        formatSuccessLabel: (name) => `Created "${name}"`,
        onCreated,
      }),
    );

    await waitFor(() => {
      expect(result.current.projectFolder).toBe("/projects");
    });

    act(() => {
      result.current.handleProjectNameChange("neurips-draft");
    });

    await act(async () => {
      await result.current.handleCreate();
    });

    expect(setupNewProjectInSpace).toHaveBeenCalledWith("/projects/my-paper");
    expect(vi.mocked(setupNewProjectInSpace).mock.calls[0]).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith('Created "neurips-draft"');
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("maps ProjectFolderExistsError to projectNameError and generic errors to createError", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const { result } = renderHook(() =>
      useProjectCreationForm({
        template: makeTemplate(),
        formatSuccessLabel: () => "Project created",
      }),
    );

    await waitFor(() => {
      expect(result.current.projectFolder).toBe("/projects");
    });

    act(() => {
      result.current.handleProjectNameChange("existing");
    });

    vi.mocked(createTemplateProject).mockRejectedValueOnce(
      new ProjectFolderExistsError(),
    );
    await act(async () => {
      await result.current.handleCreate();
    });
    expect(result.current.projectNameError).toBe(
      "A folder with this name already exists here",
    );
    expect(result.current.createError).toBeNull();

    vi.mocked(createTemplateProject).mockRejectedValueOnce(
      new Error("disk full"),
    );
    await act(async () => {
      await result.current.handleCreate();
    });
    expect(result.current.createError).toBe("disk full");

    consoleErrorSpy.mockRestore();
  });

  it("resets form state, clears errors, and refocuses input when resetKey changes", async () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ resetKey }: { resetKey: string | null }) =>
        useProjectCreationForm({
          template: resetKey ? makeTemplate(resetKey) : null,
          active: Boolean(resetKey),
          resetKey,
          autoFocusDelayMs: 150,
          formatSuccessLabel: (name) => `Created "${name}"`,
        }),
      { initialProps: { resetKey: "tpl-a" as string | null } },
    );

    const focusSpy = vi.fn();
    (
      result.current.projectNameRef as { current: HTMLInputElement | null }
    ).current = { focus: focusSpy } as unknown as HTMLInputElement;

    act(() => {
      result.current.handleProjectNameChange("draft-a");
      result.current.setPurpose("Some draft purpose");
      result.current.setRefFilesOpen(true);
      result.current.setLocationOpen(true);
      result.current.setCreateError("previous error");
    });

    expect(result.current.projectName).toBe("draft-a");
    expect(result.current.purpose).toBe("Some draft purpose");

    rerender({ resetKey: "tpl-b" });

    expect(result.current.projectName).toBe("");
    expect(result.current.purpose).toBe("");
    expect(result.current.projectNameError).toBe("");
    expect(result.current.createError).toBeNull();
    expect(result.current.refFilesOpen).toBe(false);
    expect(result.current.locationOpen).toBe(false);

    focusSpy.mockClear();
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  it("does not attach drag-drop listeners or run AI naming while inactive", async () => {
    vi.useFakeTimers();
    const addListenerSpy = vi.spyOn(window, "addEventListener");

    const { result } = renderHook(() =>
      useProjectCreationForm({
        template: null,
        active: false,
        resetKey: null,
        formatSuccessLabel: (name) => `Created "${name}"`,
      }),
    );

    act(() => {
      result.current.setPurpose(
        "A sufficiently long description for AI naming to trigger",
      );
    });

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(getCurrentWebview().onDragDropEvent).not.toHaveBeenCalled();
    expect(
      addListenerSpy.mock.calls.filter(([type]) =>
        ["dragover", "dragleave", "drop"].includes(type),
      ),
    ).toHaveLength(0);
    expect(suggestProjectName).not.toHaveBeenCalled();

    addListenerSpy.mockRestore();
  });

  it("supports browser folder picking, file picking, and drag-and-drop when isTauri is false", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    vi.mocked(pickProjectFolder).mockResolvedValue("browser-fs://folder-1");
    vi.mocked(pickProjectFiles).mockResolvedValue([
      "browser-file://notes.pdf",
      "browser-file://refs.bib",
    ]);

    const { result } = renderHook(() =>
      useProjectCreationForm({
        template: makeTemplate("neurips"),
        active: true,
        formatSuccessLabel: (name) => `Created "${name}"`,
      }),
    );

    expect(getCurrentWebview().onDragDropEvent).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.handleChooseFolder();
    });
    expect(pickProjectFolder).toHaveBeenCalledWith({
      title: "Choose Location for New Project",
    });
    expect(result.current.projectFolder).toBe("browser-fs://folder-1");
    // Browser storage roots are not reusable desktop folders (#160), so the
    // browser preview never persists them as the last project folder.
    expect(setLastProjectFolder).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.handleAddAttachments();
    });
    expect(pickProjectFiles).toHaveBeenCalledWith({
      multiple: true,
      title: "Add Reference Files",
    });
    expect(result.current.attachments).toEqual([
      "browser-file://notes.pdf",
      "browser-file://refs.bib",
    ]);

    const droppedFile = new File(["data"], "dropped.tex", {
      type: "text/plain",
    });
    vi.mocked(hasBrowserFileDrag).mockReturnValue(true);
    vi.mocked(collectBrowserDropFiles).mockResolvedValue([
      { file: droppedFile, relativePath: "dropped.tex" },
    ]);

    const dragOverEvent = new Event("dragover", { cancelable: true });
    Object.defineProperty(dragOverEvent, "dataTransfer", {
      value: { types: ["Files"] },
    });
    act(() => {
      window.dispatchEvent(dragOverEvent);
    });
    expect(result.current.isDragOver).toBe(true);
    expect(result.current.refFilesOpen).toBe(true);

    const dropEvent = new Event("drop", { cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { types: ["Files"] },
    });
    act(() => {
      window.dispatchEvent(dropEvent);
    });

    await waitFor(() => {
      expect(stageBrowserFile).toHaveBeenCalledWith(droppedFile);
      expect(result.current.attachments).toContain(
        "browser-file://dropped.tex",
      );
    });
    expect(result.current.isDragOver).toBe(false);
  });

  it("debounces AI naming by 800ms and respects manual name edits", async () => {
    vi.useFakeTimers();

    const { result } = renderHook(() =>
      useProjectCreationForm({
        template: makeTemplate("blank"),
        active: true,
        formatSuccessLabel: () => "Project created",
      }),
    );

    act(() => {
      result.current.setPurpose(
        "Research paper on transformer architectures for proteins",
      );
    });

    act(() => {
      vi.advanceTimersByTime(799);
    });
    expect(suggestProjectName).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });

    expect(suggestProjectName).toHaveBeenCalledTimes(1);
    expect(result.current.projectName).toBe("ai-suggested-paper");

    // Manual edit prevents subsequent AI naming calls
    vi.mocked(suggestProjectName).mockClear();
    act(() => {
      result.current.handleProjectNameChange("custom-name");
      result.current.setPurpose(
        "Another long description after manual edit to test guard",
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    expect(suggestProjectName).not.toHaveBeenCalled();
    expect(result.current.projectName).toBe("custom-name");
  });
});
