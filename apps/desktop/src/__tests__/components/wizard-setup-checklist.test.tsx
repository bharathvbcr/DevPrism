import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { WizardSetupChecklist } from "@/components/wizard-setup-checklist";
import { isTauri } from "@/lib/runtime/is-tauri";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";

describe("WizardSetupChecklist", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(true);

    useSettingsStore.setState({
      agentBackend: "claude-code",
    });

    useClaudeSetupStore.setState({
      status: "ready",
      isInstalling: false,
      error: null,
      version: "1.0.0",
    });

    useUvSetupStore.setState({
      status: "not-installed",
      isInstalling: false,
      error: null,
      version: null,
    });

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_claude_status") {
        return {
          installed: true,
          authenticated: true,
          binary_path: "/usr/bin/claude",
          version: "1.0.0",
          provider_kind: "claude-code",
          account_email: null,
          provider_model: null,
          provider_base_url: null,
          claude_provider_configured: true,
          missing_git: false,
        };
      }
      if (command === "list_openai_compatible_credentials") {
        return [];
      }
      if (command === "check_uv_status") {
        return { installed: false, binary_path: null, version: null };
      }
      if (command === "check_skills_installed") {
        return { installed: false, skill_count: 0 };
      }
      return null;
    });
  });

  it("uses semantic success/warning tokens and wraps detail text instead of truncating", async () => {
    render(<WizardSetupChecklist />);

    const region = await waitFor(() =>
      screen.getByRole("region", { name: "Environment setup checklist" }),
    );

    expect(region.className).toContain("border-warning/30");
    expect(region.className).toContain("bg-warning/5");
    expect(region.innerHTML).toContain("border-success/20");
    expect(region.innerHTML).toContain("bg-success/10");
    expect(region.innerHTML).toContain("text-success");
    expect(region.innerHTML).not.toMatch(/(?:text|bg|border)-(?:green|amber)-/);

    const uvDetail = screen.getByText("Optional for scientific workflows");
    expect(uvDetail.className).not.toContain("truncate");
    expect(uvDetail.className).toContain("line-clamp-2");
  });

  it("collapses optional tools behind an inline Show optional tools toggle", async () => {
    render(<WizardSetupChecklist />);

    const toggle = await waitFor(() =>
      screen.getByRole("button", { name: /Show optional tools \(1\)/i }),
    );

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Scientific skills")).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Scientific skills")).toBeInTheDocument();
    expect(
      screen.getByText("Optional — install later from Settings"),
    ).toBeInTheDocument();
  });

  it("handles structured SkillCommandError from check_skills_installed gracefully", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "check_claude_status") {
        return {
          installed: true,
          authenticated: true,
          binary_path: "/usr/bin/claude",
          version: "1.0.0",
          provider_kind: "claude-code",
          account_email: null,
          provider_model: null,
          provider_base_url: null,
          claude_provider_configured: true,
          missing_git: false,
        };
      }
      if (command === "list_openai_compatible_credentials") {
        return [];
      }
      if (command === "check_uv_status") {
        return { installed: false, binary_path: null, version: null };
      }
      if (command === "check_skills_installed") {
        throw {
          code: "PERMISSION_DENIED",
          user_message: "Could not inspect the skills directory.",
          technical_detail: "EACCES ~/.claude/skills",
          retryable: true,
        };
      }
      return null;
    });

    render(<WizardSetupChecklist />);

    const toggle = await waitFor(() =>
      screen.getByRole("button", { name: /Show optional tools \(1\)/i }),
    );
    fireEvent.click(toggle);

    expect(
      screen.getByText("Optional — install later from Settings"),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("[object Object]");
  });
});
