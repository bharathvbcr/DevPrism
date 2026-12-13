import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createEmptyBlock,
  createEmptyPersona,
  type KbChunkRow,
  type KbSourceRow,
} from "@/lib/career";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({
  open: vi.fn(),
}));

vi.mock("@/lib/career", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/career")>();
  return {
    ...actual,
    listKbChunks: vi.fn(async () => [] as KbChunkRow[]),
    listKbSources: vi.fn(async () => [] as KbSourceRow[]),
  };
});

vi.mock("@/lib/platform-dialog", () => ({
  pickProjectFiles: vi.fn(async () => null),
}));

vi.mock("@/lib/home-flow-events", () => ({
  dispatchOpenSettings: vi.fn(),
}));

vi.mock("@/lib/ollama", () => ({
  RECOMMENDED_EMBED_MODEL: { id: "embeddinggemma-2-tessl" },
  FALLBACK_EMBED_MODEL: { id: "nomic-embed-text" },
  getOllamaBaseUrl: vi.fn(() => "http://localhost:11434"),
  resolveOllamaCredential: vi.fn(() => null),
}));

vi.mock("@/stores/ollama-pull-store", () => ({
  useOllamaPullStore: vi.fn(
    (selector: (s: { pulling: boolean; pull: () => void }) => unknown) =>
      selector({ pulling: false, pull: () => {} }),
  ),
}));

vi.mock("@/components/career/publication-import-wizard", () => ({
  PublicationImportWizard: () => null,
}));

vi.mock("@/lib/career/db-events", () => ({
  CAREER_DB_CHANGED_EVENT: "career-db-changed",
  onCareerDbChanged: vi.fn(() => () => {}),
  debounce: (fn: () => void) => fn,
}));

import { BlockEditor } from "@/components/career/block-editor";
import { PersonaEditor } from "@/components/career/persona-editor";
import { AddKnowledgeDialog } from "@/components/career/synthesize/add-knowledge-dialog";
import { SynthesizeForm } from "@/components/career/synthesize/synthesize-form";
import { CareerKnowledgeTab } from "@/components/career/career-knowledge-tab";
import { ClaudeSetup } from "@/components/claude-setup";
import { useClaudeSetupStore } from "@/stores/claude-setup-store";
import { useSettingsStore } from "@/stores/settings-store";

describe("Career Forms & Setup Accessibility", () => {
  const persona = createEmptyPersona({
    id: "ai",
    label: "AI / ML",
    defaultTemplateId: "classic",
    sectionOrder: ["experience", "projects"],
  });

  const block = createEmptyBlock({
    id: "exp_a11y",
    title: "Staff Engineer",
    org: "Acme",
    personas: ["ai"],
    skills: [{ name: "python", level: 5, years: 6 }],
    bullets: [
      {
        id: "blt_1",
        canonical: "Built distributed pipeline",
        variants: { ai: "Built ML pipeline" },
        metrics: [{ value: "40%", kind: "metric" }],
        evidenceRefs: [],
        locked: false,
      },
      {
        id: "blt_2",
        canonical: "Mentored 5 engineers",
        variants: {},
        metrics: [],
        evidenceRefs: [],
        locked: false,
      },
    ],
    facts: [
      {
        id: "fact_1",
        text: "Cut p99 latency by 40%",
        skills: ["rust"],
        metrics: [{ value: "40%", kind: "metric" }],
        source: "manual",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("BlockEditor", () => {
    it("binds all Field labels, standalone group labels, and remove icon buttons", () => {
      render(
        <BlockEditor
          block={block}
          personas={[persona]}
          saving={false}
          onSave={vi.fn()}
        />,
      );

      // Field-associated controls
      expect(screen.getByLabelText("Title")).toBeInTheDocument();
      expect(screen.getByLabelText("Organization")).toBeInTheDocument();
      expect(screen.getByLabelText("Location")).toBeInTheDocument();
      expect(screen.getByLabelText("Link (optional)")).toBeInTheDocument();
      expect(screen.getByLabelText("Kind")).toBeInTheDocument();
      expect(screen.getByLabelText("Seniority")).toBeInTheDocument();
      expect(screen.getByLabelText("Start (YYYY-MM)")).toBeInTheDocument();
      expect(
        screen.getByLabelText("End (blank = present)"),
      ).toBeInTheDocument();
      expect(
        screen.getByLabelText("Domains (comma-separated)"),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("Name")).toBeInTheDocument();
      expect(screen.getByLabelText("Level")).toBeInTheDocument();
      expect(screen.getByLabelText("Years")).toBeInTheDocument();
      expect(
        screen.getByLabelText("Extra line (GPA, honors, coursework)"),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("Notes scratchpad")).toBeInTheDocument();

      // Standalone group labels
      expect(screen.getByRole("group", { name: "Skills" })).toBeInTheDocument();
      expect(
        screen.getByRole("group", { name: "Personas" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("group", { name: "Bullets" }),
      ).toBeInTheDocument();
      expect(
        screen.getAllByRole("group", { name: "Persona variants" }).length,
      ).toBeGreaterThan(0);
      expect(
        screen.getByRole("group", { name: "Knowledge / raw points" }),
      ).toBeInTheDocument();
      expect(
        screen.getAllByRole("group", { name: "Evidence (KB)" }).length,
      ).toBeGreaterThan(0);

      // Icon-only remove buttons
      expect(
        screen.getByRole("button", { name: "Remove skill python" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Remove bullet 1" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Remove fact 1" }),
      ).toBeInTheDocument();
    });
  });

  describe("PersonaEditor", () => {
    it("binds all Field labels, Skill priorities group, and Section order controls", () => {
      const personaWithSkills = createEmptyPersona({
        ...persona,
        skillWeights: { python: 1.2 },
      });
      render(
        <PersonaEditor
          persona={personaWithSkills}
          saving={false}
          onSave={vi.fn()}
        />,
      );

      expect(screen.queryByLabelText("ID")).toBeNull();
      expect(screen.getByLabelText("Label")).toBeInTheDocument();
      expect(screen.getByLabelText("Default template")).toBeInTheDocument();
      expect(screen.getByLabelText("Tone directive")).toBeInTheDocument();
      expect(
        screen.getByRole("group", { name: "Skill priorities" }),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("Skill 1")).toBeInTheDocument();
      expect(screen.getByLabelText("Priority for python")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Remove skill python" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("group", { name: "Section order" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Move Experience up" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Move Experience down" }),
      ).toBeInTheDocument();
    });
  });

  describe("AddKnowledgeDialog", () => {
    it("binds all 6 standalone labels across Documents and Quick points modes", async () => {
      const user = userEvent.setup();
      render(<AddKnowledgeDialog open={true} onOpenChange={vi.fn()} />);

      // Documents mode
      expect(screen.getByLabelText("Paste content")).toBeInTheDocument();

      // Switch to Quick points mode
      await user.click(screen.getByRole("button", { name: /Quick points/i }));
      expect(screen.getByLabelText("Paste points")).toBeInTheDocument();
      expect(screen.getByLabelText("Target block")).toBeInTheDocument();
      expect(screen.getByLabelText("New block title")).toBeInTheDocument();
      expect(screen.getByLabelText("Organization")).toBeInTheDocument();
      expect(screen.getByLabelText("Kind")).toBeInTheDocument();
    });
  });

  describe("SynthesizeForm", () => {
    it("binds Persona, Template, Save as, and collapsed Contact & summary disclosure labels", async () => {
      const user = userEvent.setup();
      render(
        <SynthesizeForm
          jdText="Senior ML Engineer"
          onJdTextChange={vi.fn()}
          summary=""
          onSummaryChange={vi.fn()}
          personaId="ai"
          onPersonaIdChange={vi.fn()}
          personas={[persona]}
          templateId="classic"
          onTemplateIdChange={vi.fn()}
          templates={[
            {
              id: "classic",
              name: "Classic",
              description: "",
              source: "",
            } as never,
          ]}
          masterPath="__create_new__"
          onMasterPathChange={vi.fn()}
          masters={[]}
          versionName=""
          onVersionNameChange={vi.fn()}
          onVersionNameTouched={vi.fn()}
          header={{
            fullName: "Ada Lovelace",
            email: "ada@example.com",
            phone: "",
            cityRegion: "",
          }}
          onHeaderChange={vi.fn()}
          running={false}
          canRun={true}
          onRun={vi.fn()}
          onCancel={vi.fn()}
          showClear={false}
          onClear={vi.fn()}
        />,
      );

      // Collapsed by default when name and email are saved
      expect(screen.queryByLabelText("Professional summary")).toBeNull();
      const disclosure = screen.getByRole("button", {
        name: /Contact & summary/i,
      });
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await user.click(disclosure);
      expect(disclosure).toHaveAttribute("aria-expanded", "true");

      expect(screen.getByLabelText("Full name")).toBeInTheDocument();
      expect(screen.getByLabelText("Professional summary")).toBeInTheDocument();
      expect(screen.getByLabelText("Persona")).toBeInTheDocument();
      expect(screen.getByLabelText("Template")).toBeInTheDocument();
      expect(screen.getByLabelText("Save as")).toBeInTheDocument();
      expect(screen.getByLabelText("Version name")).toBeInTheDocument();
    });
  });

  describe("CareerKnowledgeTab", () => {
    it("binds Paste content label to its textarea", async () => {
      render(<CareerKnowledgeTab />);
      await waitFor(() => {
        expect(screen.getByLabelText("Paste content")).toBeInTheDocument();
      });
    });
  });

  describe("ClaudeSetup", () => {
    it("associates Provider / Model Provider label with the provider selection group", () => {
      useSettingsStore.setState({
        agentBackend: "claude-code",
      });
      useClaudeSetupStore.setState({
        status: "not-authenticated",
        openAiCredentials: [],
      });

      render(<ClaudeSetup variant="provider-dialog" />);

      expect(
        screen.getByRole("group", { name: /Provider/i }),
      ).toBeInTheDocument();
    });
  });
});
