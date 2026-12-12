import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { EnvironmentOnboarding } from "@/components/environment-onboarding";
import { isTauri } from "@/lib/runtime/is-tauri";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";

describe("EnvironmentOnboarding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(true);

    useSettingsStore.setState({
      agentBackend: "native-ollama",
    });

    useSetupFlowStore.setState({
      wizardActive: false,
      onboardingDeferred: false,
      onboardingComplete: false,
    });

    useUvSetupStore.setState({
      status: "checking",
      isInstalling: false,
      error: null,
      version: null,
      binaryPath: null,
    });

    useClaudeSetupStore.setState({
      status: "checking",
      isInstalling: false,
      isLoggingIn: false,
      isSavingApiKey: false,
      isClearingApiKey: false,
      error: null,
      version: null,
      providerKind: null,
      accountEmail: null,
      providerModel: null,
      providerBaseUrl: null,
      claudeProviderConfigured: false,
      openAiCredentials: [],
      activeOpenAiCredentialId: null,
    });
  });

  it("splits Python (uv) into Required and other tools into Optional tools under Native Ollama", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_uv_status") {
        return { installed: false, binary_path: null, version: null };
      }
      if (command === "check_claude_status") {
        throw new TypeError("Cannot read properties of undefined");
      }
      if (command === "check_tectonic_bundle") {
        return {
          ready: false,
          cached: false,
          message: "Bundle not downloaded",
        };
      }
      if (command === "check_skills_installed") {
        return { installed: false, skill_count: 0, location: "" };
      }
      return null;
    });

    render(<EnvironmentOnboarding />);

    await waitFor(() => {
      expect(screen.getByText("0 of 1 required ready")).toBeInTheDocument();
    });

    const requiredSection = screen.getByRole("region", { name: "Required" });
    const optionalSection = screen.getByRole("region", {
      name: "Optional tools",
    });

    expect(
      within(requiredSection).getByText("Python (uv)"),
    ).toBeInTheDocument();
    expect(
      within(requiredSection).queryByText("Claude Code"),
    ).not.toBeInTheDocument();

    expect(
      within(optionalSection).getByText("Claude Code"),
    ).toBeInTheDocument();
    expect(
      within(optionalSection).getByText("AI Provider"),
    ).toBeInTheDocument();
    expect(
      within(optionalSection).getByText("LaTeX engine"),
    ).toBeInTheDocument();
    expect(
      within(optionalSection).getByText("Scientific Skills"),
    ).toBeInTheDocument();

    // Sole solid primary action button is on Required Python (uv)
    const uvButton = within(requiredSection).getByRole("button", {
      name: "Install",
    });
    expect(uvButton.className).toContain("bg-primary");

    // Optional tool buttons all use outline variant (not solid bg-primary)
    const optionalButtons = within(optionalSection).getAllByRole("button");
    expect(optionalButtons.length).toBeGreaterThanOrEqual(4);
    for (const button of optionalButtons) {
      expect(button.className).not.toContain("bg-primary");
    }

    // Optional section never renders destructive red error text
    expect(optionalSection.innerHTML).not.toContain("text-destructive");

    // Zero hardcoded green-* or amber-* classes
    const dialog = screen.getByRole("dialog");
    expect(dialog.innerHTML).not.toMatch(/(?:text|bg|border)-(?:green|amber)-/);
  });

  it("places Claude Code, Python (uv), and AI Provider in Required when Claude Code backend is active", async () => {
    useSettingsStore.setState({
      agentBackend: "claude-code",
    });

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_uv_status") {
        return {
          installed: true,
          binary_path: "/usr/bin/uv",
          version: "0.5.0",
        };
      }
      if (command === "check_claude_status") {
        return {
          installed: false,
          authenticated: false,
          binary_path: null,
          version: null,
          provider_kind: null,
          account_email: null,
          provider_model: null,
          provider_base_url: null,
          claude_provider_configured: false,
          missing_git: false,
        };
      }
      if (command === "check_tectonic_bundle") {
        return { ready: true, cached: true, message: null };
      }
      if (command === "check_skills_installed") {
        return { installed: false, skill_count: 0, location: "" };
      }
      return null;
    });

    render(<EnvironmentOnboarding />);

    await waitFor(() => {
      expect(screen.getByText("1 of 3 required ready")).toBeInTheDocument();
    });

    const requiredSection = screen.getByRole("region", { name: "Required" });
    const optionalSection = screen.getByRole("region", {
      name: "Optional tools",
    });

    expect(
      within(requiredSection).getByText("Claude Code"),
    ).toBeInTheDocument();
    expect(
      within(requiredSection).getByText("Python (uv)"),
    ).toBeInTheDocument();
    expect(
      within(requiredSection).getByText("AI Provider"),
    ).toBeInTheDocument();
    expect(
      within(optionalSection).getByText("LaTeX engine"),
    ).toBeInTheDocument();
    expect(
      within(optionalSection).getByText("Scientific Skills"),
    ).toBeInTheDocument();

    // Ready Python (uv) uses semantic success tokens, not hardcoded green
    expect(requiredSection.innerHTML).toContain("text-success");
    expect(requiredSection.innerHTML).toContain("border-success/20");
    expect(requiredSection.innerHTML).toContain("bg-success/10");
  });

  it("settles LaTeX engine cleanly and shows plain-language uv guidance outside Tauri", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    vi.mocked(invoke).mockRejectedValue(
      new TypeError("Cannot read properties of undefined (reading 'invoke')"),
    );

    render(<EnvironmentOnboarding />);

    await waitFor(() => {
      expect(
        screen.getByText(
          "Desktop check unavailable — click Install or retry in the desktop app.",
        ),
      ).toBeInTheDocument();
    });

    expect(
      screen.getByText(
        "Not checked in browser preview — check in the desktop app",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Checking...")).not.toBeInTheDocument();
    expect(screen.queryByText(/TypeError/i)).not.toBeInTheDocument();
  });
});
