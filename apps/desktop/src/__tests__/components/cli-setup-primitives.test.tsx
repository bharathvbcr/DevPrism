import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  getSetupSurfaceClass,
  InstallLogOutput,
  SetupCheckingCard,
  SetupErrorCard,
  SetupInstallingCard,
  SetupReadyCard,
  SetupStepRow,
} from "@/components/cli-setup-primitives";
import type { StepInfo } from "@/stores/cli-setup-shared";

describe("cli-setup-primitives", () => {
  it("getSetupSurfaceClass returns embedded and tone-specific surface classes", () => {
    expect(getSetupSurfaceClass(true, "default")).toContain("px-4 py-3");
    expect(getSetupSurfaceClass(true, "error")).not.toContain("rounded-xl");

    expect(getSetupSurfaceClass(false, "default")).toContain(
      "border-border bg-muted/30",
    );
    expect(getSetupSurfaceClass(false, "error")).toContain(
      "border-destructive/30 bg-destructive/5",
    );
    expect(getSetupSurfaceClass(false, "warning")).toContain(
      "border-warning/30 bg-warning/5",
    );
  });

  it("SetupStepRow renders label and status styling for all step statuses", () => {
    const steps: StepInfo[] = [
      { id: "1", label: "Done step", status: "complete" },
      { id: "2", label: "Active step", status: "active" },
      { id: "3", label: "Pending step", status: "pending" },
      { id: "4", label: "Error step", status: "error" },
    ];

    render(
      <div>
        {steps.map((step) => (
          <SetupStepRow key={step.id} step={step} />
        ))}
      </div>,
    );

    expect(screen.getByText("Done step")).toHaveClass("text-success");
    expect(screen.getByText("Active step")).toHaveClass("font-medium");
    expect(screen.getByText("Pending step")).toHaveClass(
      "text-muted-foreground",
    );
    expect(screen.getByText("Error step")).toHaveClass("text-destructive");
  });

  it("InstallLogOutput uses type='button', toggles via callback, and auto-scrolls when visible", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <InstallLogOutput
        logs={["first line"]}
        visible={false}
        onToggle={onToggle}
      />,
    );

    const toggleButton = screen.getByRole("button", { name: /Show logs/i });
    expect(toggleButton).toHaveAttribute("type", "button");
    expect(screen.getByText("(1)")).toBeInTheDocument();

    fireEvent.click(toggleButton);
    expect(onToggle).toHaveBeenCalledTimes(1);

    const logLine = screen.getByText("first line");
    const scrollContainer = logLine.parentElement as HTMLDivElement;
    Object.defineProperty(scrollContainer, "scrollHeight", {
      value: 240,
      configurable: true,
    });
    scrollContainer.scrollTop = 0;

    rerender(
      <InstallLogOutput
        logs={["first line", "second line"]}
        visible={true}
        onToggle={onToggle}
      />,
    );

    expect(screen.getByRole("button", { name: /Hide logs/i })).toHaveAttribute(
      "type",
      "button",
    );
    expect(scrollContainer.scrollTop).toBe(240);
  });

  it("renders SetupCheckingCard, SetupInstallingCard, SetupReadyCard, and SetupErrorCard", () => {
    const onToggleLogs = vi.fn();
    const onRetry = vi.fn();
    const steps: StepInfo[] = [
      { id: "installing", label: "Installing CLI", status: "active" },
    ];

    render(
      <div>
        <SetupCheckingCard label="Checking CLI..." isEmbedded={false} />
        <SetupInstallingCard
          title="Installing CLI"
          steps={steps}
          logs={["step 1"]}
          logsVisible={true}
          onToggleLogs={onToggleLogs}
          isEmbedded={false}
        />
        <SetupReadyCard
          title="Provider CLI"
          subtitle="Authenticated · 1.0.0"
          isEmbedded={false}
        />
        <SetupErrorCard
          title="Provider setup error"
          error="Network timeout"
          onRetry={onRetry}
          isEmbedded={false}
        />
      </div>,
    );

    expect(screen.getByText("Checking CLI...")).toBeInTheDocument();
    expect(screen.getByText("Provider CLI")).toBeInTheDocument();
    expect(screen.getByText("Authenticated · 1.0.0")).toBeInTheDocument();
    expect(screen.getByText("Provider setup error")).toBeInTheDocument();
    expect(screen.getByText("Network timeout")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
