import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ScientificSkillsOnboarding } from "@/components/scientific-skills/scientific-skills-onboarding";
import {
  type ScientificSkillsState,
  scientificSkillsReducer,
} from "@/components/scientific-skills/use-scientific-skills";
import type {
  SkillCategoryData,
  SkillCommandError,
  SkillInfo,
  SkillsStatus,
} from "@/lib/tauri/skills";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

const MOCK_CATEGORIES: SkillCategoryData[] = [
  {
    id: "bioinformatics",
    name: "Bioinformatics & Genomics",
    icon: "dna",
    skill_count: 1,
    skills: [{ name: "Scanpy (scRNA-seq)", folder: "scanpy" }],
  },
];

const MOCK_STATUS_INSTALLED: SkillsStatus = {
  installed: true,
  skill_count: 1,
  location: "/Users/test/.claude/skills",
};

const MOCK_INSTALLED_SKILLS: SkillInfo[] = [
  {
    id: "scanpy",
    name: "Scanpy (scRNA-seq)",
    domain: "bioinformatics",
    description: "Single-cell analysis",
    folder: "scanpy",
  },
];

function createBaseState(): ScientificSkillsState {
  return {
    categories: MOCK_CATEGORIES,
    selectedCategoryId: "bioinformatics",
    status: MOCK_STATUS_INSTALLED,
    installedSkills: MOCK_INSTALLED_SKILLS,
    isLoadingStatus: false,
    isLoadingCategories: false,
    statusLoadError: null,
    categoriesLoadError: null,
    loadError: null,
    actionError: null,
    installState: { status: "idle" },
    isImporting: false,
    isUninstalling: false,
    deletingSkillFolder: null,
    selectedSkill: null,
    skillContent: null,
    isLoadingContent: false,
    contentError: null,
  };
}

describe("scientificSkillsReducer", () => {
  it("never transitions installState out of idle on non-install errors", () => {
    const sampleErr: SkillCommandError = {
      code: "PERMISSION_DENIED",
      user_message: "Permission denied.",
      technical_detail: "EACCES",
      retryable: true,
    };

    let state = createBaseState();
    state = scientificSkillsReducer(state, {
      type: "LOAD_STATUS_ERROR",
      error: sampleErr,
    });
    expect(state.installState.status).toBe("idle");
    expect(state.loadError).toEqual(sampleErr);

    state = scientificSkillsReducer(state, {
      type: "LOAD_CATEGORIES_ERROR",
      error: sampleErr,
    });
    expect(state.installState.status).toBe("idle");

    state = scientificSkillsReducer(state, {
      type: "IMPORT_ERROR",
      error: sampleErr,
      sourcePath: "/tmp/bad-skill",
    });
    expect(state.installState.status).toBe("idle");
    expect(state.actionError?.action).toBe("import");

    state = scientificSkillsReducer(state, {
      type: "DELETE_ERROR",
      error: sampleErr,
      target: { name: "Scanpy (scRNA-seq)", folder: "scanpy" },
    });
    expect(state.installState.status).toBe("idle");
    expect(state.actionError?.action).toBe("delete");

    state = scientificSkillsReducer(state, {
      type: "UNINSTALL_ERROR",
      error: sampleErr,
    });
    expect(state.installState.status).toBe("idle");
    expect(state.actionError?.action).toBe("uninstall");

    state = scientificSkillsReducer(state, {
      type: "CONTENT_ERROR",
      error: sampleErr,
    });
    expect(state.installState.status).toBe("idle");
    expect(state.contentError).toEqual(sampleErr);
  });
});

describe("ScientificSkillsOnboarding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders Skeleton placeholders during initial load and shows inline recovery banner if load fails", async () => {
    let rejectCategories!: (err: unknown) => void;
    let resolveStatus!: (val: SkillsStatus) => void;

    vi.mocked(invoke).mockImplementation((command) => {
      if (command === "check_skills_installed") {
        return new Promise<SkillsStatus>((resolve) => {
          resolveStatus = resolve;
        });
      }
      if (command === "list_installed_skills") {
        return Promise.resolve([]);
      }
      if (command === "get_skill_categories") {
        return new Promise<SkillCategoryData[]>((_resolve, reject) => {
          rejectCategories = reject;
        });
      }
      return Promise.resolve(null);
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    expect(screen.getByTestId("skills-status-skeleton")).toBeInTheDocument();
    expect(
      screen.getByTestId("skills-categories-skeleton"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("skills-detail-skeleton")).toBeInTheDocument();

    resolveStatus({
      installed: false,
      skill_count: 0,
      location: "~/.claude/skills",
    });
    rejectCategories({
      code: "FILESYSTEM_ERROR",
      user_message: "Could not load skill catalog.",
      technical_detail: "I/O error",
      retryable: true,
    } satisfies SkillCommandError);

    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText("Could not load skill catalog."),
    ).toBeInTheDocument();
    expect(
      within(alert).getByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();
  });

  it("keeps the Skills browser open with an inline non-retryable banner when importing a folder without SKILL.md", async () => {
    vi.mocked(open).mockResolvedValue("/tmp/not-a-skill");
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_skills_installed") return MOCK_STATUS_INSTALLED;
      if (command === "list_installed_skills") return MOCK_INSTALLED_SKILLS;
      if (command === "get_skill_categories") return MOCK_CATEGORIES;
      if (command === "import_skill_from_folder") {
        throw {
          code: "MISSING_SKILL_MD",
          user_message:
            "No Claude skills were found in that folder. Choose a folder containing SKILL.md.",
          technical_detail: "No SKILL.md found under /tmp/not-a-skill",
          retryable: false,
        } satisfies SkillCommandError;
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await screen.findByText("Scanpy (scRNA-seq)");
    fireEvent.click(screen.getByRole("button", { name: /Import Skill/i }));

    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText(
        "No Claude skills were found in that folder. Choose a folder containing SKILL.md.",
      ),
    ).toBeInTheDocument();
    expect(
      within(alert).queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();
    expect(screen.getByText("Scanpy (scRNA-seq)")).toBeInTheDocument();
  });

  it("retries single-skill delete from inline banner without hijacking to Installation Failed", async () => {
    let deleteAttempts = 0;
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_skills_installed") return MOCK_STATUS_INSTALLED;
      if (command === "list_installed_skills") return MOCK_INSTALLED_SKILLS;
      if (command === "get_skill_categories") return MOCK_CATEGORIES;
      if (command === "delete_installed_skill") {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          throw {
            code: "PERMISSION_DENIED",
            user_message:
              "Could not delete 'scanpy'. Check folder permissions and try again.",
            technical_detail: "EACCES /Users/test/.claude/skills/scanpy",
            retryable: true,
          } satisfies SkillCommandError;
        }
        return undefined;
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await screen.findByText("Scanpy (scRNA-seq)");
    fireEvent.click(
      screen.getByRole("button", { name: "Delete Scanpy (scRNA-seq)" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Delete$/i }));

    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText(
        "Could not delete 'scanpy'. Check folder permissions and try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();

    // Technical details are hidden until expanded
    expect(
      screen.queryByText("EACCES /Users/test/.claude/skills/scanpy"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(alert).getByRole("button", { name: /Show technical details/i }),
    );
    expect(
      screen.getByText("EACCES /Users/test/.claude/skills/scanpy"),
    ).toBeInTheDocument();

    // Clicking Retry retries the exact delete operation
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(deleteAttempts).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("renders CategoryDetail content error with user_message, hidden technical detail disclosure, and Retry button", async () => {
    let contentAttempts = 0;
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_skills_installed") return MOCK_STATUS_INSTALLED;
      if (command === "list_installed_skills") return MOCK_INSTALLED_SKILLS;
      if (command === "get_skill_categories") return MOCK_CATEGORIES;
      if (command === "get_skill_content") {
        contentAttempts += 1;
        if (contentAttempts === 1) {
          throw {
            code: "NETWORK_ERROR",
            user_message:
              "Could not load skill documentation. Check your internet connection and try again.",
            technical_detail:
              "https://raw.githubusercontent.com/K-Dense-AI/scientific-agent-skills/abc/skills/scanpy/SKILL.md: HTTP 503",
            retryable: true,
          } satisfies SkillCommandError;
        }
        return "# Scanpy\n\nLoaded documentation.";
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    const skillButton = await screen.findByRole("button", {
      name: "Scanpy (scRNA-seq)",
    });
    fireEvent.click(skillButton);

    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText(
        "Could not load skill documentation. Check your internet connection and try again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/raw\.githubusercontent\.com/),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(alert).getByRole("button", { name: /Show technical details/i }),
    );
    expect(screen.getByText(/raw\.githubusercontent\.com/)).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText(/Loaded documentation\./),
    ).toBeInTheDocument();
    expect(contentAttempts).toBe(2);
  });

  it("shows Back to Skills on install failure and returns cleanly to the Skills browser", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_skills_installed") {
        return {
          installed: false,
          skill_count: 0,
          location: "~/.claude/skills",
        };
      }
      if (command === "list_installed_skills") return [];
      if (command === "get_skill_categories") return MOCK_CATEGORIES;
      if (command === "install_scientific_skills_global") {
        throw {
          code: "DOWNLOAD_FAILED",
          user_message:
            "Could not download the scientific skills archive. Check your internet connection and try again.",
          technical_detail: "connection reset by peer",
          retryable: true,
        } satisfies SkillCommandError;
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    const installBtn = await screen.findByRole("button", {
      name: /Install All/i,
    });
    fireEvent.click(installBtn);

    expect(await screen.findByText("Installation Failed")).toBeInTheDocument();
    const backBtn = screen.getByRole("button", { name: /Back to Skills/i });
    expect(backBtn).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();

    fireEvent.click(backBtn);
    expect(await screen.findByText("Scanpy (scRNA-seq)")).toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();
  });
});
