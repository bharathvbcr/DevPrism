import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { ScientificSkillsOnboarding } from "@/components/scientific-skills/scientific-skills-onboarding";
import { formatSkillError } from "@/components/scientific-skills/skill-error-formatter";

const SAMPLE_CATEGORIES = [
  {
    id: "bioinformatics",
    name: "Bioinformatics",
    icon: "dna",
    skill_count: 2,
    skills: [
      { name: "Scanpy", folder: "scanpy" },
      { name: "Biopython", folder: "biopython" },
    ],
  },
];

const SAMPLE_STATUS = {
  installed: true,
  skill_count: 2,
  location: "~/.claude/skills/",
};

const SAMPLE_INSTALLED_SKILLS = [
  {
    id: "scanpy",
    name: "Scanpy",
    domain: "bioinformatics",
    description: "Single-cell analysis",
    folder: "scanpy",
  },
  {
    id: "biopython",
    name: "Biopython",
    domain: "bioinformatics",
    description: "Biological computation",
    folder: "biopython",
  },
];

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("formatSkillError", () => {
  it("translates missing SKILL.md import error and suggests picking another folder", () => {
    const formatted = formatSkillError(
      "import",
      "Selected folder does not contain any Claude skills. A skill must contain SKILL.md.",
    );

    expect(formatted.title).toBe("No Claude skill found");
    expect(formatted.message).toContain("SKILL.md");
    expect(formatted.suggestPickAnotherFolder).toBe(true);
    expect(formatted.details).toContain(
      "Selected folder does not contain any Claude skills",
    );
  });

  it("hides raw GitHub URLs from plain-language content fetch copy while keeping details", () => {
    const raw =
      "Skill 'scanpy' not found. Last error: https://raw.githubusercontent.com/K-Dense-AI/scientific-agent-skills/abc123/scientific-skills/scanpy/SKILL.md: HTTP 404 Not Found";
    const formatted = formatSkillError("content", raw);

    expect(formatted.message).not.toContain("raw.githubusercontent.com");
    expect(formatted.message).not.toContain("HTTP 404");
    expect(formatted.details).toBe(raw);
  });

  it("translates delete and uninstall permission errors into plain language", () => {
    const deleteFormatted = formatSkillError(
      "delete",
      "Failed to delete skill scanpy: Permission denied (os error 13)",
      { skillName: "Scanpy" },
    );
    expect(deleteFormatted.title).toBe("Could not delete Scanpy");
    expect(deleteFormatted.message).toContain("permission");
    expect(deleteFormatted.details).toContain("os error 13");

    const uninstallFormatted = formatSkillError(
      "uninstall",
      "Failed to remove skills: Permission denied (os error 13)",
    );
    expect(uninstallFormatted.title).toBe("Could not uninstall skills");
    expect(uninstallFormatted.message).toContain("permission");
  });
});

describe("ScientificSkillsOnboarding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("shows Skeleton placeholders while initial categories and status are pending", async () => {
    const categoriesDeferred = createDeferred<typeof SAMPLE_CATEGORIES>();
    const statusDeferred = createDeferred<typeof SAMPLE_STATUS>();
    const installedDeferred = createDeferred<typeof SAMPLE_INSTALLED_SKILLS>();

    vi.mocked(invoke).mockImplementation((command) => {
      if (command === "get_skill_categories") return categoriesDeferred.promise;
      if (command === "check_skills_installed") return statusDeferred.promise;
      if (command === "list_installed_skills") return installedDeferred.promise;
      return Promise.resolve(null);
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    expect(
      document.querySelectorAll('[data-slot="skeleton"]').length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByText(/0 skills across 0 groups/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Select a category")).not.toBeInTheDocument();

    categoriesDeferred.resolve(SAMPLE_CATEGORIES);
    statusDeferred.resolve(SAMPLE_STATUS);
    installedDeferred.resolve(SAMPLE_INSTALLED_SKILLS);

    await waitFor(() => {
      expect(screen.getByText(/2 skills across 1 groups/i)).toBeInTheDocument();
    });
    expect(screen.getByText("Scanpy")).toBeInTheDocument();
  });

  it("renders inline error banners with working Retry buttons when categories or status fail to load", async () => {
    let categoriesAttempts = 0;
    let statusAttempts = 0;

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_skill_categories") {
        categoriesAttempts += 1;
        if (categoriesAttempts === 1) {
          throw new Error("catalog ipc unavailable");
        }
        return SAMPLE_CATEGORIES;
      }
      if (command === "check_skills_installed") {
        statusAttempts += 1;
        if (statusAttempts === 1) {
          throw new Error("failed to inspect ~/.claude/skills");
        }
        return SAMPLE_STATUS;
      }
      if (command === "list_installed_skills") {
        return SAMPLE_INSTALLED_SKILLS;
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Could not load skill categories"),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Could not check installed skills"),
      ).toBeInTheDocument();
    });

    expect(
      screen.queryByText(/0 skills across 0 groups/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();

    const alerts = screen.getAllByRole("alert");
    const categoriesAlert = alerts.find((el) =>
      el.textContent?.includes("Could not load skill categories"),
    );
    const statusAlert = alerts.find((el) =>
      el.textContent?.includes("Could not check installed skills"),
    );

    expect(categoriesAlert).toBeDefined();
    expect(statusAlert).toBeDefined();

    fireEvent.click(
      within(categoriesAlert!).getByRole("button", { name: "Retry" }),
    );
    await waitFor(() => {
      expect(screen.getByText("Scanpy")).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Could not load skill categories"),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(statusAlert!).getByRole("button", { name: "Retry" }),
    );
    await waitFor(() => {
      expect(screen.getByText("2 installed")).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Could not check installed skills"),
    ).not.toBeInTheDocument();
  });

  it("keeps the Skills browser mounted on import error and offers Choose Another Folder and Dismiss", async () => {
    vi.mocked(open)
      .mockResolvedValueOnce("/tmp/not-a-skill")
      .mockResolvedValueOnce("/tmp/valid-skill");

    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "get_skill_categories") return SAMPLE_CATEGORIES;
      if (command === "check_skills_installed") return SAMPLE_STATUS;
      if (command === "list_installed_skills") return SAMPLE_INSTALLED_SKILLS;
      if (command === "import_skill_from_folder") {
        const sourcePath = (args as { sourcePath?: string })?.sourcePath;
        if (sourcePath === "/tmp/not-a-skill") {
          throw "Selected folder does not contain any Claude skills. A skill must contain SKILL.md.";
        }
        return [
          {
            id: "custom-skill",
            name: "Custom Skill",
            domain: "custom",
            description: "Imported",
            folder: "custom-skill",
          },
        ];
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Scanpy")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Import Skill/i }));

    await waitFor(() => {
      expect(screen.getByText("No Claude skill found")).toBeInTheDocument();
    });

    // Browser stays mounted; install failure dialog does not appear
    expect(screen.getByText("Scanpy")).toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();
    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(([cmd]) => cmd === "install_scientific_skills_global"),
    ).toBe(false);

    // Clicking Choose Another Folder opens folder picker again and recovers
    fireEvent.click(
      screen.getByRole("button", { name: "Choose Another Folder" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText("No Claude skill found"),
      ).not.toBeInTheDocument();
    });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("closes delete confirmation on failure, shows inline banner, and retries only delete_installed_skill", async () => {
    let deleteAttempts = 0;

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_skill_categories") return SAMPLE_CATEGORIES;
      if (command === "check_skills_installed") return SAMPLE_STATUS;
      if (command === "list_installed_skills") return SAMPLE_INSTALLED_SKILLS;
      if (command === "delete_installed_skill") {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          throw "Failed to delete skill scanpy: Permission denied (os error 13)";
        }
        return null;
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Scanpy")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete Scanpy" }));
    expect(screen.getByText("Delete Skill")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(screen.getByText("Could not delete Scanpy")).toBeInTheDocument();
    });

    // Confirmation dialog is closed and browser stays mounted
    expect(screen.queryByText("Delete Skill")).not.toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();
    expect(screen.getByText("Scanpy")).toBeInTheDocument();

    const alert = screen.getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(deleteAttempts).toBe(2);
      expect(
        screen.queryByText("Could not delete Scanpy"),
      ).not.toBeInTheDocument();
    });

    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(([cmd]) => cmd === "install_scientific_skills_global"),
    ).toBe(false);
  });

  it("closes uninstall confirmation on failure, shows inline banner, and retries only uninstall_scientific_skills", async () => {
    let uninstallAttempts = 0;

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_skill_categories") return SAMPLE_CATEGORIES;
      if (command === "check_skills_installed") return SAMPLE_STATUS;
      if (command === "list_installed_skills") return SAMPLE_INSTALLED_SKILLS;
      if (command === "uninstall_scientific_skills") {
        uninstallAttempts += 1;
        if (uninstallAttempts === 1) {
          throw "Failed to remove skills: Permission denied (os error 13)";
        }
        return null;
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("2 installed")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /^Uninstall$/i }));
    expect(screen.getByText("Uninstall All Skills")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Uninstall All" }));

    await waitFor(() => {
      expect(
        screen.getByText("Could not uninstall skills"),
      ).toBeInTheDocument();
    });

    expect(screen.queryByText("Uninstall All Skills")).not.toBeInTheDocument();
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();

    const alert = screen.getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(uninstallAttempts).toBe(2);
      expect(
        screen.queryByText("Could not uninstall skills"),
      ).not.toBeInTheDocument();
    });

    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(([cmd]) => cmd === "install_scientific_skills_global"),
    ).toBe(false);
  });

  it("opens Installation Failed on install error with Retry, Back to Skills, and Close actions", async () => {
    const onClose = vi.fn();
    let installAttempts = 0;

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_skill_categories") return SAMPLE_CATEGORIES;
      if (command === "check_skills_installed") {
        return { installed: false, skill_count: 0, location: "" };
      }
      if (command === "list_installed_skills") return [];
      if (command === "install_scientific_skills_global") {
        installAttempts += 1;
        throw "Failed to clone repository: connection timed out";
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={onClose} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Install All/i }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Install All/i }));

    await waitFor(() => {
      expect(screen.getByText("Installation Failed")).toBeInTheDocument();
    });
    expect(installAttempts).toBe(1);

    // Retry re-invokes install_scientific_skills_global
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(installAttempts).toBe(2);
      expect(screen.getByText("Installation Failed")).toBeInTheDocument();
    });

    // Back to Skills returns to browser without closing the modal
    fireEvent.click(screen.getByRole("button", { name: "Back to Skills" }));
    await waitFor(() => {
      expect(screen.getByText("Scanpy")).toBeInTheDocument();
    });
    expect(screen.queryByText("Installation Failed")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Trigger install failure again and verify Close invokes onClose
    fireEvent.click(screen.getByRole("button", { name: /Install All/i }));
    await waitFor(() => {
      expect(screen.getByText("Installation Failed")).toBeInTheDocument();
    });

    const closeButton = screen
      .getAllByRole("button", { name: "Close" })
      .find((button) => button.textContent?.trim() === "Close");
    expect(closeButton).toBeDefined();
    fireEvent.click(closeButton!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows plain-language error copy, hides raw GitHub URLs behind details toggle, and retries get_skill_content in CategoryDetail", async () => {
    let contentAttempts = 0;
    const rawGitHubError =
      "Skill 'scanpy' not found. Last error: https://raw.githubusercontent.com/K-Dense-AI/scientific-agent-skills/deadbeef/scientific-skills/scanpy/SKILL.md: HTTP 404 Not Found";

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_skill_categories") return SAMPLE_CATEGORIES;
      if (command === "check_skills_installed") return SAMPLE_STATUS;
      if (command === "list_installed_skills") return SAMPLE_INSTALLED_SKILLS;
      if (command === "get_skill_content") {
        contentAttempts += 1;
        if (contentAttempts === 1) {
          throw rawGitHubError;
        }
        return "# Scanpy\nSingle-cell analysis toolkit.";
      }
      return null;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Scanpy")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scanpy" }));

    await waitFor(() => {
      expect(
        screen.getByText("Skill documentation unavailable"),
      ).toBeInTheDocument();
    });

    // Raw GitHub URL is hidden by default
    expect(
      screen.queryByText(/raw\.githubusercontent\.com/i),
    ).not.toBeInTheDocument();

    // Expanding technical details reveals the raw error
    const detailsToggle = screen.getByRole("button", {
      name: "Show technical details",
    });
    expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(detailsToggle);
    expect(detailsToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByText(/raw\.githubusercontent\.com/i),
    ).toBeInTheDocument();

    // Retry re-invokes get_skill_content for the same skill without closing it
    const alert = screen.getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(contentAttempts).toBe(2);
      expect(
        screen.getByText(/Single-cell analysis toolkit\./i),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("scanpy")).toBeInTheDocument();
  });
});
