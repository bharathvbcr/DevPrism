import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PersonaEditor } from "@/components/career/persona-editor";
import { BlockEditor } from "@/components/career/block-editor";
import { CreateVariantDialog } from "@/components/workspace/resume-organizer/create-variant-dialog";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { OutlinePanel } from "@/components/workspace/outline-panel";
import type { ExperienceBlock, Persona } from "@/lib/career";

vi.mock("@/lib/career", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/career")>();
  return {
    ...actual,
    listKbChunks: vi.fn().mockResolvedValue([]),
  };
});

const samplePersona: Persona = {
  id: "persona-1",
  label: "Systems Engineer",
  toneDirective: "Concise and impact-focused",
  sectionOrder: ["experience", "projects", "education"],
  skillWeights: { Rust: 1.5 },
  defaultTemplateId: "",
};

const sampleBlock: ExperienceBlock = {
  id: "block-1",
  kind: "experience",
  title: "Senior Engineer",
  org: "Acme Corp",
  location: "Remote",
  url: "https://acme.example",
  dateRange: { start: "2023-01", end: null },
  domains: ["systems"],
  seniorityLevel: "senior",
  personas: ["persona-1"],
  bullets: [
    {
      id: "bullet-1",
      canonical: "Reduced compile latency by 40%.",
      variants: {},
      metrics: [],
      evidenceRefs: [],
      locked: false,
    },
  ],
  skills: [{ name: "Rust", level: 4 }],
  facts: [],
  notes: "",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("Accessible form controls and icon buttons", () => {
  it("exposes accessible labels in PersonaEditor", () => {
    render(
      <PersonaEditor persona={samplePersona} saving={false} onSave={vi.fn()} />,
    );

    expect(screen.getByLabelText("ID")).toBeTruthy();
    expect(screen.getByLabelText("Label")).toBeTruthy();
    expect(screen.getByLabelText("Tone directive")).toBeTruthy();
    expect(
      screen.getByLabelText("Skill weights (skill:weight, comma-separated)"),
    ).toBeTruthy();
    expect(
      screen.getByLabelText("Reorder (comma-separated section ids)"),
    ).toBeTruthy();
    expect(
      screen.getByRole("combobox", { name: "Default template" }),
    ).toBeTruthy();
  });

  it("exposes accessible labels and delete icon buttons in BlockEditor", () => {
    render(
      <BlockEditor
        block={sampleBlock}
        personas={[samplePersona]}
        saving={false}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Title")).toBeTruthy();
    expect(screen.getByLabelText("Organization")).toBeTruthy();
    expect(screen.getByLabelText("Location")).toBeTruthy();
    expect(screen.getByLabelText("Link (optional)")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Kind" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Seniority" })).toBeTruthy();
    expect(screen.getByLabelText("Start (YYYY-MM)")).toBeTruthy();
    expect(screen.getByLabelText("End (blank = present)")).toBeTruthy();
    expect(screen.getByLabelText("Domains (comma-separated)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete bullet" })).toBeTruthy();
  });

  it("exposes accessible labels in CreateVariantDialog", () => {
    render(<CreateVariantDialog open={true} onOpenChange={vi.fn()} />);

    expect(screen.getByLabelText("Variant Name *")).toBeTruthy();
    expect(screen.getByLabelText("Target Company")).toBeTruthy();
    expect(screen.getByLabelText("Target Role")).toBeTruthy();
    expect(
      screen.getByRole("combobox", { name: "Seniority Level" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("combobox", { name: "Initial Status" }),
    ).toBeTruthy();
    expect(
      screen.getByLabelText("Target Job Description (Optional)"),
    ).toBeTruthy();
  });

  it("exposes accessible filter input and icon buttons in ProblemsDock", () => {
    render(<ProblemsDock isOpen={true} onToggle={vi.fn()} />);

    const filterInput = screen.getByLabelText("Filter problems");
    expect(filterInput).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Close Problems Dock" }),
    ).toBeTruthy();

    fireEvent.change(filterInput, { target: { value: "undefined" } });
    expect(
      screen.getByRole("button", { name: "Clear problems filter" }),
    ).toBeTruthy();
  });

  it("exposes accessible filter input and icon buttons in OutlinePanel", () => {
    render(<OutlinePanel />);

    const filterInput = screen.getByLabelText("Filter outline headings");
    expect(filterInput).toBeTruthy();
    expect(screen.getByRole("button", { name: "Collapse All" })).toBeTruthy();

    fireEvent.change(filterInput, { target: { value: "intro" } });
    expect(
      screen.getByRole("button", { name: "Clear heading filter" }),
    ).toBeTruthy();
  });
});
