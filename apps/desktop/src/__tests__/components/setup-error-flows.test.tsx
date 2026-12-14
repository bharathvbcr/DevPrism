import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { SettingsDialog } from "@/components/settings-dialog";
import { ScientificSkillsOnboarding } from "@/components/scientific-skills/scientific-skills-onboarding";
import { TooltipProvider } from "@/components/ui/tooltip";
import { isTauri } from "@/lib/runtime/is-tauri";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";
import { useGroqSetupStore } from "@/stores/groq-setup-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";

describe("Setup error flows across stores, Settings Environment, and Scientific Skills", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(true);

    useSettingsStore.setState({
      agentBackend: "native-ollama",
    });
    useSpacesStore.setState({
      pendingSettingsDetailSection: null,
    });
    useUvSetupStore.setState({
      status: "checking",
      isInstalling: false,
      error: null,
      setupError: null,
      version: null,
      binaryPath: null,
    });
    useGroqSetupStore.setState({
      status: "checking",
      isInstalling: false,
      isVerifyingKey: false,
      error: null,
      setupError: null,
      version: null,
      apiKeyConfigured: false,
    });
    useCursorSetupStore.setState({
      status: "checking",
      isInstalling: false,
      isLoggingIn: false,
      isSavingApiKey: false,
      error: null,
      setupError: null,
      version: null,
    });
  });

  it("normalizes Groq and Cursor setup store errors and blocks unguarded IPC outside Tauri", async () => {
    vi.mocked(isTauri).mockReturnValue(false);

    await useGroqSetupStore.getState().checkStatus();
    await useCursorSetupStore.getState().checkStatus();

    expect(invoke).not.toHaveBeenCalledWith("check_groq_cli_status");
    expect(invoke).not.toHaveBeenCalledWith("check_cursor_cli_status");
    expect(useGroqSetupStore.getState().status).toBe("error");
    expect(useGroqSetupStore.getState().error).toBe(
      "Desktop check unavailable — click Install or retry in the desktop app.",
    );
    expect(useGroqSetupStore.getState().setupError?.technicalDetail).toContain(
      "check_groq_cli_status",
    );

    expect(useCursorSetupStore.getState().status).toBe("error");
    expect(useCursorSetupStore.getState().error).toBe(
      "Desktop check unavailable — click Install or retry in the desktop app.",
    );
    expect(
      useCursorSetupStore.getState().setupError?.technicalDetail,
    ).toContain("check_cursor_cli_status");
  });

  it("renders browser preview notice, Python (uv) SetupErrorCallout, and resolved DevPrism row in Settings Environment", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    useSpacesStore.setState({ pendingSettingsDetailSection: "environment" });

    render(
      <TooltipProvider>
        <SettingsDialog open={true} appVersion="" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Check failed")).toBeInTheDocument();
    });

    expect(
      screen.getByText(
        "Running in browser preview. Local Python, skills, and version checks require the DevPrism desktop app.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Desktop check unavailable — click Install or retry in the desktop app.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Browser preview")).toBeInTheDocument();
    expect(screen.queryByText("Checking...")).toBeNull();
    expect(screen.queryByText(/TypeError/i)).toBeNull();

    // Guarded listeners must not call raw Tauri listen outside Tauri
    expect(listen).not.toHaveBeenCalled();

    // Retry, Install, Technical details, and Copy details are present
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "Install" }).length,
    ).toBeGreaterThanOrEqual(1);
    const detailsToggle = screen.getByRole("button", {
      name: "Technical details",
    });
    expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Copy details" }),
    ).toBeInTheDocument();
  });

  it("resolves empty appVersion cleanly inside Tauri without stalling on Checking...", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "check_uv_status") {
        throw new TypeError("uv probe crashed");
      }
      if (cmd === "check_skills_installed") {
        return { installed: false, skill_count: 0, location: "" };
      }
      return undefined;
    });
    useSpacesStore.setState({ pendingSettingsDetailSection: "environment" });

    render(
      <TooltipProvider>
        <SettingsDialog open={true} appVersion="" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Check failed")).toBeInTheDocument();
    });

    expect(screen.getByText("Version unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Checking...")).toBeNull();
    expect(
      screen.getByText("Couldn't check Python (uv) — click Install or retry."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/TypeError/i)).toBeNull();
  });

  it("renders an inline error with Retry when Scientific Skills categories fail to load", async () => {
    const user = userEvent.setup();
    vi.mocked(isTauri).mockReturnValue(true);
    let attempts = 0;
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "get_skill_categories") {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError("Cannot read properties of undefined");
        }
        return [
          {
            id: "bio",
            name: "Bioinformatics",
            icon: "dna",
            skill_count: 1,
            skills: [{ name: "SeqKit", folder: "seqkit" }],
          },
        ];
      }
      if (cmd === "check_skills_installed") {
        return {
          installed: false,
          skill_count: 0,
          location: "~/.claude/skills",
        };
      }
      if (cmd === "list_installed_skills") {
        return [];
      }
      return undefined;
    });

    render(<ScientificSkillsOnboarding onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Could not load skill categories"),
      ).toBeInTheDocument();
    });

    expect(screen.queryByText(/0 skills across 0 groups/i)).toBeNull();
    expect(screen.queryByText(/TypeError/i)).toBeNull();

    // Expanding Technical details reveals the logged diagnostic error
    // Onboarding errors use the skill-error formatter from #122.
    fireEvent.click(
      screen.getByRole("button", { name: "Show technical details" }),
    );
    expect(
      screen.getByText(/Cannot read properties of undefined/),
    ).toBeInTheDocument();

    // Clicking Retry recovers and renders loaded categories
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(
        screen.getAllByText("Bioinformatics").length,
      ).toBeGreaterThanOrEqual(1);
    });
  });
});
