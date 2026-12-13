import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ErrorFallback } from "@/components/error-fallback";
import { ScopedErrorBoundary } from "@/components/scoped-error-boundary";
import { useLogStore } from "@/lib/debug/log-store";

describe("ErrorFallback", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>();

  beforeEach(() => {
    vi.clearAllMocks();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  it("hides stack traces by default, reveals them on expand, and copies details", async () => {
    const error = new Error("Fatal layout crash");
    error.stack = "Error: Fatal layout crash\n    at App (App.tsx:42:10)";
    const reset = vi.fn();

    render(<ErrorFallback error={error} resetErrorBoundary={reset} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();

    // Stack trace and raw error message must not be visible by default
    expect(screen.queryByText(/Fatal layout crash/)).not.toBeInTheDocument();
    expect(screen.queryByText(/App\.tsx:42:10/)).not.toBeInTheDocument();

    // Expand Technical details
    const toggle = screen.getByRole("button", { name: /Technical details/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const pre = screen.getByTestId("error-technical-details");
    expect(pre).toHaveTextContent("Fatal layout crash");
    expect(pre).toHaveTextContent("App.tsx:42:10");

    // Copy details
    fireEvent.click(screen.getByRole("button", { name: /Copy details/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole("button", { name: /Copied/i }),
      ).toBeInTheDocument();
    });
    expect(writeText.mock.calls[0]?.[0]).toContain("Fatal layout crash");
    expect(writeText.mock.calls[0]?.[0]).toContain("App.tsx:42:10");

    // Try again resets boundary
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});

describe("ScopedErrorBoundary", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>();

  beforeEach(() => {
    vi.clearAllMocks();
    useLogStore.getState().clear();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  it("isolates errors, logs via createLogger, supports retry, and hides stack by default", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    let shouldThrow = true;

    function FlakyChild() {
      if (shouldThrow) {
        const err = new Error("Pane render boom");
        err.stack =
          "Error: Pane render boom\n    at FlakyChild (test.tsx:10:5)";
        throw err;
      }
      return <div data-testid="healthy-child">Healthy content</div>;
    }

    render(
      <ScopedErrorBoundary
        scope="test-pane"
        variant="pane"
        title="Pane failed"
        description="Something went wrong in this pane."
        retryLabel="Retry pane"
      >
        <FlakyChild />
      </ScopedErrorBoundary>,
    );

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("Pane failed")).toBeInTheDocument();
    expect(screen.queryByText(/Pane render boom/)).not.toBeInTheDocument();

    // Logged to useLogStore via createLogger
    const logs = useLogStore.getState().getEntries();
    expect(
      logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.source === "error-boundary" &&
          entry.message.includes("test-pane"),
      ),
    ).toBe(true);

    // Reveal technical details
    fireEvent.click(screen.getByRole("button", { name: /Technical details/i }));
    expect(screen.getByTestId("error-technical-details")).toHaveTextContent(
      "Pane render boom",
    );

    // Resolve error and click Retry pane
    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: /Retry pane/i }));
    expect(screen.getByTestId("healthy-child")).toBeInTheDocument();

    consoleError.mockRestore();
  });

  it("resets automatically when resetKeys change and supports route variant secondaryAction", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const onSecondary = vi.fn();

    function CrashingRoute({ routeKey }: { routeKey: string }) {
      if (routeKey === "broken") {
        throw new Error("Route chunk failed");
      }
      return <div data-testid="route-ok">Route ready: {routeKey}</div>;
    }

    const { rerender } = render(
      <ScopedErrorBoundary
        scope="test-route"
        variant="route"
        title="Route couldn't load"
        description="Try again or go back."
        resetKeys={["broken"]}
        secondaryAction={{
          label: "Back to projects",
          onClick: (reset) => {
            onSecondary();
            reset();
          },
        }}
      >
        <CrashingRoute routeKey="broken" />
      </ScopedErrorBoundary>,
    );

    expect(screen.getByText("Route couldn't load")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Try again/i }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Back to projects/i }));
    expect(onSecondary).toHaveBeenCalledTimes(1);

    // Changing resetKeys clears the boundary automatically
    rerender(
      <ScopedErrorBoundary
        scope="test-route"
        variant="route"
        title="Route couldn't load"
        description="Try again or go back."
        resetKeys={["healthy"]}
      >
        <CrashingRoute routeKey="healthy" />
      </ScopedErrorBoundary>,
    );

    expect(screen.getByTestId("route-ok")).toHaveTextContent(
      "Route ready: healthy",
    );

    consoleError.mockRestore();
  });
});
