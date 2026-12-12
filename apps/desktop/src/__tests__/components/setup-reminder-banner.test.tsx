import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SetupReminderBanner } from "@/components/setup-reminder-banner";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useProjectStore } from "@/stores/project-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useUvSetupStore } from "@/stores/uv-setup-store";

describe("SetupReminderBanner", () => {
  beforeEach(() => {
    localStorage.clear();
    useSettingsStore.setState({ agentBackend: "claude-code" });
    useSetupFlowStore.setState({
      onboardingDeferred: false,
      onboardingComplete: false,
      wizardActive: false,
    });
    useProjectStore.setState({ recentProjects: [] });
    useClaudeSetupStore.setState({
      status: "not-installed",
      checkStatus: vi.fn(async () => {}),
    });
    useUvSetupStore.setState({
      status: "not-installed",
      checkStatus: vi.fn(async () => {}),
    });
  });

  it("is suppressed when onboarding is deferred and no projects exist", () => {
    useSetupFlowStore.setState({
      onboardingDeferred: true,
      onboardingComplete: false,
    });
    useProjectStore.setState({ recentProjects: [] });

    render(<SetupReminderBanner onOpenSettings={vi.fn()} />);

    expect(
      screen.queryByText("Create your first project"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Finish environment setup"),
    ).not.toBeInTheDocument();
  });

  it("renders setup hint and persists 3-day dismissal TTL for non-deferred users", async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    useProjectStore.setState({
      recentProjects: [
        {
          path: "/tmp/paper",
          name: "Paper",
          lastOpened: Date.now(),
        },
      ],
    });

    const { unmount } = render(
      <SetupReminderBanner onOpenSettings={onOpenSettings} />,
    );

    expect(screen.getByText("Finish environment setup")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(
      screen.queryByText("Finish environment setup"),
    ).not.toBeInTheDocument();
    expect(localStorage.getItem("devprism.setup-banner-dismissed")).toBe("1");
    expect(
      localStorage.getItem("devprism.setup-banner-dismissed-at"),
    ).toBeTruthy();

    unmount();

    // Still dismissed within the 3-day TTL
    render(<SetupReminderBanner onOpenSettings={onOpenSettings} />);
    expect(
      screen.queryByText("Finish environment setup"),
    ).not.toBeInTheDocument();
  });
});
