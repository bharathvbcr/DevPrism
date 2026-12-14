import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  CliSetupShell,
  getSetupSurfaceClass,
  InstallLogOutput,
  SetupStepRow,
} from "@/components/cli-setup-shell";
import { CursorSetup } from "@/components/cursor-setup";
import { GroqSetup } from "@/components/groq-setup";
import type { StepInfo } from "@/stores/create-cli-setup-store";
import { useCursorSetupStore } from "@/stores/cursor-setup-store";
import { useGroqSetupStore } from "@/stores/groq-setup-store";

const SAMPLE_STEPS: StepInfo[] = [
  { id: "installing", label: "Installing CLI", status: "complete" },
  { id: "verifying", label: "Verifying installation", status: "active" },
  { id: "complete", label: "Ready to use", status: "pending" },
];

describe("cli-setup-shell primitives", () => {
  it("computes embedded vs default surface classes for all tones", () => {
    expect(getSetupSurfaceClass(true)).toContain("px-4 py-3");
    expect(getSetupSurfaceClass(false, "default")).toContain("border-border");
    expect(getSetupSurfaceClass(false, "error")).toContain(
      "border-destructive/30",
    );
    expect(getSetupSurfaceClass(false, "warning")).toContain(
      "border-warning/30",
    );
  });

  it("renders SetupStepRow label and error styling", () => {
    render(
      <SetupStepRow
        step={{ id: "s1", label: "Failed step", status: "error" }}
      />,
    );
    const label = screen.getByText("Failed step");
    expect(label).toHaveClass("text-destructive-text");
  });

  it("renders InstallLogOutput with type=button and toggles visibility", () => {
    const onToggle = vi.fn();
    render(
      <InstallLogOutput
        logs={["first line", "second line"]}
        visible={true}
        onToggle={onToggle}
      />,
    );

    const button = screen.getByRole("button", { name: /Hide logs/i });
    expect(button).toHaveAttribute("type", "button");
    expect(screen.getByText("first line")).toBeInTheDocument();
    expect(screen.getByText("second line")).toBeInTheDocument();

    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("CliSetupShell", () => {
  const baseProps = {
    status: "checking" as const,
    isInstalling: false,
    error: null,
    installSteps: SAMPLE_STEPS,
    installLogs: ["log-1"],
    installLogsVisible: false,
    onToggleInstallLogs: vi.fn(),
    onCheckStatus: vi.fn(),
    checkingLabel: "Checking Demo CLI...",
    installingTitle: "Installing Demo CLI",
    readyTitle: "Demo CLI",
    readySubtitle: "Authenticated · 1.2.3",
    errorTitle: "Demo setup error",
    renderNotInstalled: (surfaceClass: string) => (
      <div className={surfaceClass}>Not installed slot</div>
    ),
    renderNotAuthenticated: (surfaceClass: string) => (
      <div className={surfaceClass}>Not authenticated slot</div>
    ),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("invokes onCheckStatus once on mount and renders checking state", () => {
    const onCheckStatus = vi.fn();
    const { rerender } = render(
      <CliSetupShell {...baseProps} onCheckStatus={onCheckStatus} />,
    );

    expect(onCheckStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Checking Demo CLI...")).toBeInTheDocument();

    rerender(
      <CliSetupShell
        {...baseProps}
        status="ready"
        onCheckStatus={onCheckStatus}
      />,
    );
    expect(onCheckStatus).toHaveBeenCalledTimes(1);
  });

  it("renders installing state with steps and InstallLogOutput", () => {
    render(
      <CliSetupShell
        {...baseProps}
        status="not-installed"
        isInstalling={true}
      />,
    );

    expect(screen.getByText("Installing Demo CLI")).toBeInTheDocument();
    expect(screen.getByText("Installing CLI")).toBeInTheDocument();
    expect(screen.getByText("Verifying installation")).toBeInTheDocument();
    const toggleBtn = screen.getByRole("button", { name: /Show logs/i });
    expect(toggleBtn).toHaveAttribute("type", "button");
  });

  it("renders optional intermediate slot before ready/error states", () => {
    render(
      <CliSetupShell
        {...baseProps}
        status="not-authenticated"
        renderIntermediate={(surfaceClass) => (
          <div className={surfaceClass}>Signing in...</div>
        )}
      />,
    );

    expect(screen.getByText("Signing in...")).toBeInTheDocument();
  });

  it("renders ready card with title and subtitle", () => {
    render(<CliSetupShell {...baseProps} status="ready" />);

    expect(screen.getByText("Demo CLI")).toBeInTheDocument();
    expect(screen.getByText("Authenticated · 1.2.3")).toBeInTheDocument();
  });

  it("renders error card and retries checkStatus on click", () => {
    const onCheckStatus = vi.fn();
    render(
      <CliSetupShell
        {...baseProps}
        status="error"
        error="Something broke"
        onCheckStatus={onCheckStatus}
      />,
    );

    expect(screen.getByText("Demo setup error")).toBeInTheDocument();
    expect(screen.getByText("Something broke")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(onCheckStatus).toHaveBeenCalledTimes(2);
  });

  it("renders not-installed and not-authenticated slots", () => {
    const { rerender } = render(
      <CliSetupShell {...baseProps} status="not-installed" />,
    );
    expect(screen.getByText("Not installed slot")).toBeInTheDocument();

    rerender(<CliSetupShell {...baseProps} status="not-authenticated" />);
    expect(screen.getByText("Not authenticated slot")).toBeInTheDocument();
  });
});

describe("CursorSetup and GroqSetup via CliSetupShell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders CursorSetup signing-in intermediate state", () => {
    useCursorSetupStore.setState({
      status: "not-authenticated",
      isInstalling: false,
      isLoggingIn: true,
      checkStatus: vi.fn(),
    });

    render(<CursorSetup variant="embedded" />);
    expect(screen.getByText("Signing in to Cursor")).toBeInTheDocument();
  });

  it("renders GroqSetup ready state with version", () => {
    useGroqSetupStore.setState({
      status: "ready",
      isInstalling: false,
      version: "0.3.1",
      apiKeyConfigured: true,
      checkStatus: vi.fn(),
    });

    render(<GroqSetup />);
    expect(screen.getByText("Groq")).toBeInTheDocument();
    expect(
      screen.getByText("API key configured · groq-code-cli 0.3.1"),
    ).toBeInTheDocument();
  });
});
