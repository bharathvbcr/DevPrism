import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { PipelineBoard } from "@/components/career/synthesize/pipeline-board";

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: vi.fn(() => true),
  resolveAiProvider: vi.fn(() => ({
    providerCredentialId: "ollama-1",
    model: "llama3.2",
    baseUrl: "http://localhost:11434",
    numCtx: null,
    temperature: null,
    backend: "ollama" as const,
  })),
}));

const idleProps = {
  stage: null,
  stageId: "idle" as const,
  events: [],
  report: null,
  elapsedMs: 0,
  running: false,
};

describe("PipelineBoard", () => {
  it("renders a clean empty preview state when idle without ML jargon", () => {
    render(<PipelineBoard {...idleProps} />);

    expect(screen.getByLabelText("Synthesis output")).toBeInTheDocument();
    expect(screen.getByText("Ready to tailor a resume")).toBeInTheDocument();
    expect(screen.queryByText("Run blocked")).toBeNull();
    expect(screen.queryByText(/Hybrid-score/i)).toBeNull();
    expect(screen.queryByText(/Knapsack-select/i)).toBeNull();
  });

  it("renders RunProgressView with plain-language stage labels when running", () => {
    render(
      <PipelineBoard
        {...idleProps}
        running
        stageId="scoring"
        stage={{
          id: "scoring",
          label: "Matching experience",
          progress: 0.35,
        }}
      />,
    );

    expect(screen.getByText("Analyze job")).toBeInTheDocument();
    expect(screen.getByText("Match experience")).toBeInTheDocument();
    expect(screen.getByText("Choose highlights")).toBeInTheDocument();
    expect(screen.queryByText("Ready to tailor a resume")).toBeNull();
  });

  it("renders RunProgressView when viewing a historical run", () => {
    render(
      <PipelineBoard
        {...idleProps}
        stageId="done"
        viewingStoredRunId="run_1"
        stage={{
          id: "done",
          label: "Stored run",
          progress: 1,
        }}
      />,
    );

    expect(screen.getByText("Stored run")).toBeInTheDocument();
    expect(screen.queryByText("Ready to tailor a resume")).toBeNull();
  });
});
