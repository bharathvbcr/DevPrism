import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createEmptyPersona, type SynthesisRun } from "@/lib/career";
import { PersonaEditor } from "@/components/career/persona-editor";
import { RunsHistory } from "@/components/career/synthesize/runs-history";

describe("PersonaEditor structured controls", () => {
  it("hides raw ID and saves structured skillWeights and reordered sectionOrder", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const persona = createEmptyPersona({
      id: "ai-ml",
      label: "AI / ML",
      defaultTemplateId: "ats-single-column",
      skillWeights: { python: 1.2 },
      sectionOrder: ["experience", "projects", "education"],
    });

    render(<PersonaEditor persona={persona} saving={false} onSave={onSave} />);

    // Raw ID field is hidden
    expect(screen.queryByLabelText("ID")).toBeNull();
    expect(screen.queryByDisplayValue("ai-ml")).toBeNull();

    // Add a second skill priority row
    await user.click(screen.getByRole("button", { name: /add skill/i }));
    await user.type(screen.getByLabelText("Skill 2"), "rust");
    const weightInput = screen.getByLabelText("Priority for rust");
    await user.clear(weightInput);
    await user.type(weightInput, "1.5");

    // Reorder sections: move Projects up before Experience
    await user.click(screen.getByRole("button", { name: "Move Projects up" }));

    await user.click(screen.getByRole("button", { name: /save persona/i }));

    expect(onSave).toHaveBeenCalledOnce();
    const saved = onSave.mock.calls[0][0];
    expect(saved.id).toBe("ai-ml");
    expect(saved.skillWeights).toEqual({ python: 1.2, rust: 1.5 });
    expect(saved.sectionOrder).toEqual(["projects", "experience", "education"]);
  });
});

describe("RunsHistory", () => {
  it("renders template name and timestamp without raw jdHash", () => {
    const runRow: SynthesisRun = {
      id: "run_1",
      jdHash: "deadbeef1234567890",
      personaId: "ai-ml",
      templateId: "ats-single-column",
      reportJson: {
        profile: { roleTitle: "Staff ML Engineer" },
        scored: [],
        selectedBlockIds: [],
      },
      createdAt: Date.UTC(2026, 5, 10, 14, 30),
    };

    render(
      <RunsHistory
        runs={[runRow]}
        loading={false}
        error={null}
        activeRunId={null}
        personaLabel={(id) => (id === "ai-ml" ? "AI / ML" : id)}
        onRefresh={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByText(/Staff ML Engineer/)).toBeInTheDocument();
    expect(screen.getByText(/AI \/ ML/)).toBeInTheDocument();
    expect(screen.getByText(/ATS single column/)).toBeInTheDocument();
    expect(screen.queryByText(/deadbeef1234567890/)).toBeNull();
  });
});
