import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { App } from "@/App";
import { useCareerStore } from "@/stores/career-store";
import { useDocumentStore } from "@/stores/document-store";

vi.mock("next-themes", () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  useTheme: () => ({ resolvedTheme: "light", theme: "light" }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => []),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: vi.fn(async () => {}),
    setTheme: vi.fn(async () => {}),
  }),
}));

vi.mock("@/hooks/use-keyboard-shortcuts", () => ({
  useKeyboardShortcuts: () => {},
}));

vi.mock("@/hooks/use-updater", () => ({
  useUpdater: () => ({
    status: { state: "idle" },
    installUpdate: vi.fn(),
  }),
}));

vi.mock("@/lib/personalization", () => ({
  syncPersonalizationEnabled: vi.fn(async () => {}),
  scheduleIdentityProfileSync: vi.fn(),
}));

vi.mock("@/lib/semantic-layer-bridge", () => ({
  watchSemanticLayerConfigSync: () => () => {},
}));

vi.mock("@/components/browser-preview-banner", () => ({
  BrowserPreviewBanner: () => null,
}));

vi.mock("@/components/ollama-pull-banner", () => ({
  OllamaPullBanner: () => null,
}));

vi.mock("@/components/environment-onboarding", () => ({
  EnvironmentOnboarding: () => null,
}));

vi.mock("@/components/project-picker", () => ({
  ProjectPicker: () => <div data-testid="mock-project-picker">Projects</div>,
}));

vi.mock("@/components/workspace/track-changes-pdf-dialog", () => ({
  TrackChangesPdfDialog: () => null,
}));

const routeCrash = {
  workspace: false,
  career: false,
};

vi.mock("@/components/workspace/workspace-layout", () => ({
  WorkspaceLayout: () => {
    if (routeCrash.workspace) {
      throw new Error("Workspace lazy route crash");
    }
    return <div data-testid="mock-workspace-layout">Workspace OK</div>;
  },
}));

vi.mock("@/components/career/career-view", () => ({
  CareerView: () => {
    if (routeCrash.career) {
      throw new Error("Career lazy route crash");
    }
    return <div data-testid="mock-career-view">Career OK</div>;
  },
}));

describe("App route-level error boundaries", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    routeCrash.workspace = false;
    routeCrash.career = false;

    useCareerStore.setState({ careerOpen: false });
    useDocumentStore.setState({
      projectRoot: null,
      initialized: false,
      files: [],
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    cleanup();
  });

  it("renders route fallback for WorkspaceLayout with Try again and Back to projects", async () => {
    routeCrash.workspace = true;
    useDocumentStore.setState({
      projectRoot: "/mock/project",
      initialized: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Workspace couldn't load")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Try again recovers once underlying crash resolves
    routeCrash.workspace = false;
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    await waitFor(() => {
      expect(screen.getByTestId("mock-workspace-layout")).toBeInTheDocument();
    });
  });

  it("returns to ProjectPicker when Back to projects is clicked from WorkspaceLayout fallback", async () => {
    routeCrash.workspace = true;
    useDocumentStore.setState({
      projectRoot: "/mock/project",
      initialized: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Workspace couldn't load")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Back to projects/i }));

    await waitFor(() => {
      expect(screen.getByTestId("mock-project-picker")).toBeInTheDocument();
    });
    expect(useDocumentStore.getState().projectRoot).toBeNull();
  });

  it("renders route fallback for CareerView and returns to ProjectPicker on Back to projects", async () => {
    routeCrash.career = true;
    useCareerStore.setState({ careerOpen: true });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Career view couldn't load")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Back to projects/i }));

    await waitFor(() => {
      expect(screen.getByTestId("mock-project-picker")).toBeInTheDocument();
    });
    expect(useCareerStore.getState().careerOpen).toBe(false);
  });
});
