import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PipelineBoard } from "@/components/career/synthesize/pipeline-board";

const idleProps = {
  stage: null,
  stageId: "idle" as const,
  events: [],
  report: null,
  elapsedMs: 0,
  running: false,
};

describe("PipelineBoard", () => {
  it("renders a collapsed idle pipeline summary by default and expands plain-language steps on click", async () => {
    const user = userEvent.setup();
    render(<PipelineBoard {...idleProps} />);

    expect(screen.getByLabelText("Synthesis pipeline")).toBeInTheDocument();
    expect(screen.getByText("Synthesis pipeline")).toBeInTheDocument();
    expect(screen.getByText("Idle")).toBeInTheDocument();
    expect(screen.queryByText("Run blocked")).toBeNull();

    const toggle = screen.getByRole("button", { name: /Synthesis pipeline/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Analyze JD")).toBeNull();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Analyze JD")).toBeInTheDocument();
    expect(
      screen.getByText(
        /Rank your experience blocks against the role requirements/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Choose the strongest blocks that fit your template length/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Review accuracy, verify claims, and fix formatting issues/,
      ),
    ).toBeInTheDocument();

    // No technical jargon in stage descriptions
    expect(screen.queryByText(/Hybrid-score/i)).toBeNull();
    expect(screen.queryByText(/Knapsack-select/i)).toBeNull();
    expect(screen.queryByText(/invariant failures/i)).toBeNull();
  });

  it("renders RunProgressView when a run is active", () => {
    render(
      <PipelineBoard
        {...idleProps}
        running={true}
        stageId="analyzing"
        stage={{
          id: "analyzing",
          label: "Analyzing job description",
          detail: "Extracting key skills",
          progress: 0.2,
        }}
      />,
    );

    expect(screen.getByText("Analyzing job description")).toBeInTheDocument();
    expect(screen.queryByText("Show steps")).toBeNull();
  });
});
