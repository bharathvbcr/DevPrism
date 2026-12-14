import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createEmptyPersona } from "@/lib/career";
import { PersonaEditor } from "@/components/career/persona-editor";

describe("PersonaEditor structured controls", () => {
  it("edits and persists skillWeights and sectionOrder without raw IDs or comma-separated syntax", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const persona = createEmptyPersona({
      id: "ai",
      label: "AI / ML",
      defaultTemplateId: "ats-single-column",
      skillWeights: { python: 1.2 },
      sectionOrder: ["experience", "projects"],
    });

    render(<PersonaEditor persona={persona} saving={false} onSave={onSave} />);

    // Add a new skill priority row
    await user.click(screen.getByRole("button", { name: /add skill/i }));
    const secondSkillInput = screen.getByLabelText("Skill 2 name");
    await user.type(secondSkillInput, "PyTorch");

    // Reorder sections: move Projects up above Experience
    await user.click(screen.getByRole("button", { name: "Move Projects up" }));

    // Add Education to section order
    await user.click(screen.getByRole("button", { name: "Education" }));

    await user.click(screen.getByRole("button", { name: /save persona/i }));

    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ai",
        label: "AI / ML",
        skillWeights: { python: 1.2, PyTorch: 1.2 },
        sectionOrder: ["projects", "experience", "education"],
      }),
    );
  });

  it("supports removing a skill row and a section from custom order", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const persona = createEmptyPersona({
      id: "backend",
      label: "Backend",
      defaultTemplateId: "ats-single-column",
      skillWeights: { rust: 1.5, go: 1.0 },
      sectionOrder: ["experience", "skills"],
    });

    render(<PersonaEditor persona={persona} saving={false} onSave={onSave} />);

    await user.click(screen.getByRole("button", { name: "Remove skill go" }));
    await user.click(
      screen.getByRole("button", {
        name: "Remove Skills from section order",
      }),
    );

    await user.click(screen.getByRole("button", { name: /save persona/i }));

    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "backend",
        skillWeights: { rust: 1.5 },
        sectionOrder: ["experience"],
      }),
    );
  });
});
