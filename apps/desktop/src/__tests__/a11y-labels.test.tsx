import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CreateVariantDialog } from "@/components/workspace/resume-organizer/create-variant-dialog";
import { PersonaEditor } from "@/components/career/persona-editor";
import { ProblemsDock } from "@/components/workspace/problems-dock";
import { OutlinePanel } from "@/components/workspace/outline-panel";
import { DebugPage } from "@/components/debug/debug-page";
import { useDocumentStore } from "@/stores/document-store";
import type { Persona } from "@/lib/career";

// Import the static accessibility verifier to ensure regressions are caught.
// @ts-expect-error CommonJS Node verification script
import { auditSource } from "../../../../scripts/verify-a11y-labels.js";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => []),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

afterEach(() => {
  cleanup();
});

describe("Programmatic accessibility labels (WCAG 2.2 Level A)", () => {
  it("CreateVariantDialog pairs all labels with inputs and SelectTriggers", () => {
    render(<CreateVariantDialog open={true} onOpenChange={vi.fn()} />);

    expect(screen.getByLabelText(/variant name/i)).toBeTruthy();
    expect(screen.getByLabelText(/company/i)).toBeTruthy();
    expect(screen.getByLabelText(/role/i)).toBeTruthy();
    expect(screen.getByLabelText(/job description/i)).toBeTruthy();

    const senioritySelect = screen.getByRole("combobox", {
      name: /seniority/i,
    });
    expect(senioritySelect).toBeTruthy();
    expect(senioritySelect.getAttribute("aria-labelledby")).toBeTruthy();

    const statusSelect = screen.getByRole("combobox", { name: /status/i });
    expect(statusSelect).toBeTruthy();
    expect(statusSelect.getAttribute("aria-labelledby")).toBeTruthy();
  });

  it("PersonaEditor wires Field labels to inputs, textareas, and SelectTriggers via useId()", () => {
    const persona: Persona = {
      id: "systems-eng",
      label: "Systems Engineer",
      defaultTemplateId: "jake",
      toneDirective: "Emphasize technical depth and measurable outcomes.",
      sectionOrder: ["experience", "education", "skills"],
      skillWeights: { Rust: 1.5 },
    };

    render(<PersonaEditor persona={persona} saving={false} onSave={vi.fn()} />);

    expect(screen.getByLabelText(/^id$/i)).toBeTruthy();
    expect(screen.getByLabelText(/^label$/i)).toBeTruthy();
    expect(screen.getByLabelText(/tone directive/i)).toBeTruthy();
    expect(screen.getByLabelText(/skill weights/i)).toBeTruthy();
    expect(screen.getByLabelText(/reorder/i)).toBeTruthy();

    const defaultTemplate = screen.getByRole("combobox", {
      name: /default template/i,
    });
    expect(defaultTemplate.getAttribute("aria-labelledby")).toBeTruthy();
  });

  it("ProblemsDock exposes accessible names on filter input and close icon button", () => {
    render(<ProblemsDock isOpen={true} onToggle={vi.fn()} />);

    expect(
      screen.getByRole("textbox", { name: /filter problems/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /close problems dock/i }),
    ).toBeTruthy();
  });

  describe("OutlinePanel", () => {
    beforeEach(() => {
      useDocumentStore.setState({
        files: [
          {
            id: "main.tex",
            name: "main.tex",
            relativePath: "main.tex",
            absolutePath: "/tmp/main.tex",
            type: "tex",
            content:
              "\\section{Introduction}\n\\subsection{Background}\n\\section{Methods}\n",
            isDirty: false,
          },
        ],
        activeFileId: "main.tex",
      });
    });

    it("labels filter input and keeps Collapse All / Expand All aria-label synchronized with title", () => {
      render(<OutlinePanel />);

      expect(
        screen.getByRole("textbox", { name: /filter headings/i }),
      ).toBeTruthy();

      const toggleBtn = screen.getByRole("button", { name: "Collapse All" });
      expect(toggleBtn.getAttribute("title")).toBe("Collapse All");

      fireEvent.click(toggleBtn);

      const expandedBtn = screen.getByRole("button", { name: "Expand All" });
      expect(expandedBtn.getAttribute("title")).toBe("Expand All");
    });
  });

  it("DebugPage labels log filters, search input, and Clear logs icon button", () => {
    render(<DebugPage />);

    expect(
      screen.getByRole("combobox", { name: /filter by log level/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("combobox", { name: /filter by source/i }),
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /search logs/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /clear logs/i })).toBeTruthy();
  });
});

describe("Static a11y verifier (scripts/verify-a11y-labels.js)", () => {
  it("flags unlabeled Input, SelectTrigger, icon-only Button, and unassociated Label", () => {
    const badCode = `
      export function BadComponent() {
        return (
          <div>
            <Label>Orphan label</Label>
            <Input placeholder="Search..." />
            <Select>
              <SelectTrigger><SelectValue /></SelectTrigger>
            </Select>
            <Button size="icon"><XIcon /></Button>
          </div>
        );
      }
    `;

    const violations = auditSource(badCode, "BadComponent.tsx");
    const rules = violations.map((v: { rule: string }) => v.rule);

    expect(rules).toContain("label-control-association");
    expect(rules).toContain("control-accessible-name");
    expect(rules).toContain("select-trigger-label");
    expect(rules).toContain("icon-button-label");
  });

  it("passes when controls and icon buttons are properly labeled", () => {
    const goodCode = `
      export function GoodComponent() {
        const id = useId();
        const selectLabelId = useId();
        return (
          <div>
            <Label htmlFor={id}>Name</Label>
            <Input id={id} />
            <Label id={selectLabelId} htmlFor="s">Status</Label>
            <Select>
              <SelectTrigger id="s" aria-labelledby={selectLabelId}>
                <SelectValue />
              </SelectTrigger>
            </Select>
            <Button size="icon" aria-label="Close"><XIcon /></Button>
          </div>
        );
      }
    `;

    const violations = auditSource(goodCode, "GoodComponent.tsx");
    expect(violations).toEqual([]);
  });
});
