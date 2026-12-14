import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { isTauri } from "@/lib/runtime/is-tauri";
import { useCareerStore } from "@/stores/career-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSynthesisStore } from "@/stores/synthesis-store";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: vi.fn(() => Promise.resolve()),
  }),
}));

const changeHandlers = new Set<() => void>();
vi.mock("@/lib/career/db-events", () => ({
  CAREER_DB_CHANGED_EVENT: "career-db-changed",
  onCareerDbChanged: vi.fn((handler: () => void) => {
    changeHandlers.add(handler);
    return () => changeHandlers.delete(handler);
  }),
  debounce: (fn: () => void) => fn,
}));

vi.mock("@/components/career/career-database-tab", () => ({
  CareerDatabaseTab: () => <div data-testid="tab-database">Database panel</div>,
}));

vi.mock("@/components/career/career-knowledge-tab", () => ({
  CareerKnowledgeTab: () => (
    <div data-testid="tab-knowledge">Knowledge panel</div>
  ),
}));

vi.mock("@/components/career/career-synthesize-tab", () => ({
  CareerSynthesizeTab: () => (
    <div data-testid="tab-synthesize">Synthesize panel</div>
  ),
}));

import { CareerView } from "@/components/career/career-view";

describe("CareerView", () => {
  beforeEach(() => {
    vi.mocked(isTauri).mockReturnValue(true);
    useCareerStore.setState({
      careerOpen: true,
      activeTab: "database",
      blocks: [],
      personas: [],
      selectedBlockId: null,
      selectedPersonaId: null,
      blocksMissingEmbeddings: 0,
      loading: false,
      saving: false,
      error: null,
      loadAll: vi.fn(async () => {}),
      closeCareer: vi.fn(),
      setActiveTab: useCareerStore.getState().setActiveTab,
    });
    useSynthesisStore.setState({
      readiness: {
        checkedAt: Date.now(),
        text: {
          status: "ok",
          available: true,
          backend: "ollama",
          model: "llama3.2",
          streams: true,
          issue: null,
          message: "Ollama ready",
        },
        embeddings: {
          status: "ok",
          available: true,
          issue: null,
          message: "Semantic search ready",
        },
        data: {
          status: "ok",
          blockCount: 2,
          blocksMissingEmbeddings: 0,
          kbSourceCount: 1,
          kbChunksMissingEmbeddings: 0,
          message: "2 experience blocks · 1 knowledge source",
        },
        canRunWithAi: true,
        embeddingsDown: false,
      },
      readinessLoading: false,
      refreshReadiness: vi.fn(async () => {}),
    });
    useSettingsStore.setState({
      resumeHeader: {
        fullName: "Ada Lovelace",
        email: "ada@example.com",
        phone: "",
        cityRegion: "",
      },
      resumeSummary: "",
    });
  });

  it("shows the desktop gate when not running in Tauri", () => {
    vi.mocked(isTauri).mockReturnValue(false);
    render(<CareerView />);

    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Career" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Desktop required")).toBeInTheDocument();
    expect(
      screen.getByText(/only available in the DevPrism desktop app/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /database/i })).toBeNull();
  });

  it("renders career tabs in the desktop app", () => {
    render(<CareerView />);

    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Career" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Master experience database")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /database/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /knowledge/i })).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: /synthesize/i }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("tab-database")).toBeInTheDocument();
  });

  it("switches tabs when a tab trigger is clicked", async () => {
    const user = userEvent.setup();
    render(<CareerView />);

    await user.click(screen.getByRole("tab", { name: /knowledge/i }));
    expect(useCareerStore.getState().activeTab).toBe("knowledge");
    expect(screen.getByTestId("tab-knowledge")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /synthesize/i }));
    expect(useCareerStore.getState().activeTab).toBe("synthesize");
    expect(screen.getByTestId("tab-synthesize")).toBeInTheDocument();
  });

  it("calls closeCareer when Projects is clicked", async () => {
    const user = userEvent.setup();
    const closeCareer = vi.fn();
    useCareerStore.setState({ closeCareer });

    render(<CareerView />);
    await user.click(screen.getByRole("button", { name: /projects/i }));
    expect(closeCareer).toHaveBeenCalledOnce();
  });

  it("refetches career + readiness state on external DB change events", () => {
    useCareerStore.setState({
      loadAll: vi.fn(async () => {}),
      closeCareer: vi.fn(),
    });
    const refreshReadiness = vi.fn(async () => {});
    useSynthesisStore.setState({ refreshReadiness });
    changeHandlers.clear();

    render(<CareerView />);
    expect(changeHandlers.size).toBeGreaterThan(0);

    for (const handler of [...changeHandlers]) handler();

    expect(useCareerStore.getState().loadAll).toHaveBeenCalled();
    expect(refreshReadiness).toHaveBeenCalled();
  });

  it("exposes health status popover and Resume profile dialog across all tabs", async () => {
    const user = userEvent.setup();
    render(<CareerView />);

    const healthTrigger = screen.getByRole("button", {
      name: /Career health: Ready/i,
    });
    const profileTrigger = screen.getByRole("button", {
      name: /Resume profile/i,
    });
    expect(healthTrigger).toBeInTheDocument();
    expect(profileTrigger).toBeInTheDocument();

    // Open health popover
    await user.click(healthTrigger);
    expect(await screen.findByText("AI writing")).toBeInTheDocument();
    expect(screen.getByText("Semantic search")).toBeInTheDocument();
    expect(screen.getByText("Experience blocks")).toBeInTheDocument();
    expect(screen.getByText("Knowledge sources")).toBeInTheDocument();

    // Switch to Knowledge and Synthesize tabs — header tools remain accessible
    await user.click(screen.getByRole("tab", { name: /knowledge/i }));
    expect(
      screen.getByRole("button", { name: /Resume profile/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /synthesize/i }));
    await user.click(screen.getByRole("button", { name: /Resume profile/i }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Resume profile");
    expect(screen.getByLabelText("Full name")).toHaveValue("Ada Lovelace");
    expect(screen.getByLabelText("Email")).toHaveValue("ada@example.com");
    expect(screen.getByLabelText("Professional summary")).toBeInTheDocument();
  });
});
