import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SynthesisReadiness } from "@/lib/resume-synthesis/preflight";
import { useSynthesisStore } from "@/stores/synthesis-store";
import { ReadinessStrip } from "@/components/career/synthesize/readiness-strip";

const dispatchOpenSettings = vi.fn();
vi.mock("@/lib/home-flow-events", () => ({
  dispatchOpenSettings: (...args: unknown[]) => dispatchOpenSettings(...args),
}));

vi.mock("@/stores/ollama-pull-store", () => ({
  useOllamaPullStore: (
    selector: (s: { pulling: boolean; pull: () => Promise<void> }) => unknown,
  ) =>
    selector({
      pulling: false,
      pull: vi.fn(async () => {}),
    }),
}));

vi.mock("@/stores/claude-setup-store", () => ({
  useClaudeSetupStore: {
    getState: () => ({ openAiCredentials: [] }),
  },
}));

function makeReadiness(
  overrides: Partial<SynthesisReadiness> = {},
): SynthesisReadiness {
  return {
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
      blockCount: 3,
      blocksMissingEmbeddings: 0,
      kbSourceCount: 2,
      kbChunksMissingEmbeddings: 0,
      message: "3 blocks · 2 knowledge sources",
    },
    canRunWithAi: true,
    embeddingsDown: false,
    ...overrides,
  };
}

describe("ReadinessStrip", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSynthesisStore.setState({
      readiness: null,
      readinessLoading: false,
    });
  });

  it("renders a compact healthy single-line summary with one Add knowledge button when ready", () => {
    useSynthesisStore.setState({ readiness: makeReadiness() });
    render(
      <ReadinessStrip
        blockCount={3}
        onAddKnowledge={vi.fn()}
        onImportResume={vi.fn()}
        onOpenDatabase={vi.fn()}
      />,
    );

    expect(screen.getByText("Ready")).toBeInTheDocument();
    expect(
      screen.getByText(
        /3 experience blocks · 2 knowledge notes · AI & semantic search ready/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /add knowledge/i }),
    ).toHaveLength(1);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("expands only failing or degraded checks with one action button per issue and no jargon", async () => {
    const user = userEvent.setup();
    const onAddKnowledge = vi.fn();
    const onImportResume = vi.fn();

    useSynthesisStore.setState({
      readiness: makeReadiness({
        embeddings: {
          status: "warn",
          available: false,
          issue: "no-model",
          message:
            "No semantic search model is installed. Install one or configure a provider in AI settings.",
        },
        data: {
          status: "error",
          blockCount: 0,
          blocksMissingEmbeddings: 0,
          kbSourceCount: 0,
          kbChunksMissingEmbeddings: 0,
          message: "No experience blocks yet",
        },
        embeddingsDown: true,
      }),
    });

    render(
      <ReadinessStrip
        blockCount={0}
        onAddKnowledge={onAddKnowledge}
        onImportResume={onImportResume}
        onOpenDatabase={vi.fn()}
      />,
    );

    expect(screen.getByText("Setup needed")).toBeInTheDocument();
    expect(screen.getByText("Experience blocks")).toBeInTheDocument();
    expect(screen.getByText("Semantic search")).toBeInTheDocument();
    expect(screen.getByText("Knowledge notes")).toBeInTheDocument();
    // Healthy AI writer check is NOT expanded
    expect(screen.queryByText("AI writer")).toBeNull();
    // Add knowledge appears exactly once (inside the Knowledge notes issue row)
    expect(
      screen.getAllByRole("button", { name: /add knowledge/i }),
    ).toHaveLength(1);
    // No raw model names
    expect(screen.queryByText(/nomic-embed-text/i)).toBeNull();
    expect(screen.queryByText(/tessl-embed/i)).toBeNull();

    await user.click(screen.getByRole("button", { name: /import resume/i }));
    expect(onImportResume).toHaveBeenCalledOnce();

    await user.click(screen.getByRole("button", { name: /add knowledge/i }));
    expect(onAddKnowledge).toHaveBeenCalledOnce();
  });
});
