import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ResilientSurface } from "@/components/resilience/resilient-surface";
import { ErrorFallback } from "@/components/error-fallback";
import { useResilienceStore } from "@/stores/resilience-store";
import { useDocumentStore } from "@/stores/document-store";
import { useLogStore } from "@/lib/debug/log-store";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

function ThrowingChild({
  shouldThrow,
  message = "Simulated surface failure",
}: {
  shouldThrow: boolean;
  message?: string;
}) {
  if (shouldThrow) {
    throw new Error(message);
  }
  return <div data-testid="healthy-child">Healthy content</div>;
}

describe("ResilientSurface and ErrorFallback", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    useResilienceStore.getState().reset();
    useLogStore.getState().clear();
    useDocumentStore.setState({
      projectRoot: "/mock/project",
      files: [],
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("isolates crashes, records incident in resilience store, logs via createLogger, and hides stack trace by default", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(
      <ResilientSurface surfaceId="editor" title="Editor paused">
        <ThrowingChild shouldThrow message="Rich editor AST crash" />
      </ResilientSurface>,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(screen.getByText("Editor paused")).toBeInTheDocument();

    // Stack trace / error message hidden behind collapsed Technical details
    expect(screen.queryByText(/Rich editor AST crash/)).not.toBeInTheDocument();

    // Recorded in resilience store and structured logger
    const incidents = useResilienceStore.getState().incidents;
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.surfaceId).toBe("editor");
    expect(incidents[0]?.message).toBe("Rich editor AST crash");

    const logEntries = useLogStore.getState().getEntries();
    expect(
      logEntries.some(
        (e) =>
          e.source === "resilience" &&
          e.level === "error" &&
          e.message === "Surface render error",
      ),
    ).toBe(true);

    // Expanding Technical details reveals error message and surface ID
    fireEvent.click(screen.getByRole("button", { name: /Technical details/i }));
    expect(
      screen.getAllByText(/Rich editor AST crash/).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Surface: editor/)).toBeInTheDocument();

    // Copying diagnostic report copies structured JSON
    fireEvent.click(
      screen.getByRole("button", { name: /Copy diagnostic report/i }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copiedPayload = JSON.parse(writeText.mock.calls[0][0] as string) as {
      surfaceId: string;
      error: { message: string };
    };
    expect(copiedPayload.surfaceId).toBe("editor");
    expect(copiedPayload.error.message).toBe("Rich editor AST crash");
  });

  it("promotes safe-mode action after two crashes within 30 seconds and resolves the crash loop", () => {
    let crashNow = true;
    const onActivateSafeMode = vi.fn(() => {
      crashNow = false;
    });

    function LoopComponent() {
      if (crashNow) {
        throw new Error("Repeated crash");
      }
      return <div data-testid="recovered">Safe mode recovered</div>;
    }

    render(
      <ResilientSurface
        surfaceId="editor"
        safeModeAction={{
          label: "Switch to Source mode",
          description: "Use plain source mode instead.",
          onActivate: onActivateSafeMode,
        }}
      >
        <LoopComponent />
      </ResilientSurface>,
    );

    // First crash: safe mode button not promoted yet
    expect(
      screen.queryByRole("button", { name: "Switch to Source mode" }),
    ).not.toBeInTheDocument();

    // Retry triggers second crash within 30s -> crash loop detected
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    const safeModeButton = screen.getByRole("button", {
      name: "Switch to Source mode",
    });
    expect(safeModeButton).toBeInTheDocument();
    expect(useResilienceStore.getState().surfaces.editor?.inCrashLoop).toBe(
      true,
    );

    // Activating safe mode resolves loop and renders healthy child
    fireEvent.click(safeModeButton);
    expect(onActivateSafeMode).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("recovered")).toBeInTheDocument();
    expect(useResilienceStore.getState().surfaces.editor?.safeModeActive).toBe(
      true,
    );
    expect(useResilienceStore.getState().surfaces.editor?.inCrashLoop).toBe(
      false,
    );
  });

  it("offers Save all and reload when dirty files exist and runs saveAllFiles before reloading", async () => {
    const saveAllFiles = vi.fn().mockResolvedValue(undefined);
    const onReload = vi.fn();

    useDocumentStore.setState({
      projectRoot: "/mock/project",
      files: [
        {
          id: "main",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/project/main.tex",
          type: "tex",
          isDirty: true,
          content: "\\documentclass{article}",
        },
      ],
      saveAllFiles,
    });

    render(
      <ErrorFallback
        error={new Error("Root crash")}
        resetErrorBoundary={vi.fn()}
        onReload={onReload}
      />,
    );

    expect(screen.getByText(/You have 1 unsaved file/i)).toBeInTheDocument();
    const saveAndReloadBtn = screen.getByRole("button", {
      name: /Save all and reload/i,
    });
    fireEvent.click(saveAndReloadBtn);

    await waitFor(() => {
      expect(saveAllFiles).toHaveBeenCalledTimes(1);
      expect(onReload).toHaveBeenCalledTimes(1);
    });
  });

  it("still allows reload if saveAllFiles fails during ErrorFallback recovery", async () => {
    const saveAllFiles = vi.fn().mockRejectedValue(new Error("Disk full"));
    const onReload = vi.fn();

    useDocumentStore.setState({
      projectRoot: "/mock/project",
      files: [
        {
          id: "main",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/mock/project/main.tex",
          type: "tex",
          isDirty: true,
          content: "unsaved text",
        },
      ],
      saveAllFiles,
    });

    render(
      <ErrorFallback
        error={new Error("Root crash")}
        resetErrorBoundary={vi.fn()}
        onReload={onReload}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Save all and reload/i }),
    );

    await waitFor(() => {
      expect(screen.getByText(/Failed to save all files/i)).toBeInTheDocument();
      expect(screen.getByText(/Disk full/i)).toBeInTheDocument();
    });
    expect(onReload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Reload anyway/i }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("degrades safely if resilience or document stores throw during fallback rendering", () => {
    const resilienceSpy = vi
      .spyOn(useResilienceStore, "getState")
      .mockImplementation(() => {
        throw new Error("Resilience store corrupted");
      });
    const documentSpy = vi
      .spyOn(useDocumentStore, "getState")
      .mockImplementation(() => {
        throw new Error("Document store corrupted");
      });

    try {
      render(
        <ErrorFallback
          error={new Error("Catastrophic failure")}
          resetErrorBoundary={vi.fn()}
          onReload={vi.fn()}
        />,
      );

      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByText("Something went wrong")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Try again" }),
      ).toBeInTheDocument();
    } finally {
      resilienceSpy.mockRestore();
      documentSpy.mockRestore();
    }
  });
});
