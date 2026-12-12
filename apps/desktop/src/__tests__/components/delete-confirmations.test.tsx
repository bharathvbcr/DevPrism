import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { VariantInfo } from "@/lib/tauri/variants";
import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import {
  createEmptyBlock,
  createEmptyPersona,
  type KbSourceRow,
} from "@/lib/career";

// Tauri event listener mock
const listeners: Record<
  string,
  Array<(event: { payload: unknown }) => void>
> = {};

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (event: string, callback: (event: { payload: unknown }) => void) => {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(callback);
      return () => {
        listeners[event] = (listeners[event] || []).filter(
          (cb) => cb !== callback,
        );
      };
    },
  ),
}));

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const deleteKbSourceMock = vi.fn(async (_id: string) => {});
const listKbSourcesMock = vi.fn(async () => [] as KbSourceRow[]);
const listKbChunksMock = vi.fn(async () => []);

vi.mock("@/lib/career", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/career")>();
  return {
    ...actual,
    listPersonas: vi.fn(async () => []),
    listKbSources: (...args: unknown[]) => listKbSourcesMock(...(args as [])),
    listKbChunks: (...args: unknown[]) => listKbChunksMock(...(args as [])),
    deleteKbSource: (...args: unknown[]) =>
      deleteKbSourceMock(...(args as [string])),
  };
});

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  },
}));

import { VariantCard } from "@/components/workspace/resume-organizer/variant-card";
import { CareerDatabaseTab } from "@/components/career/career-database-tab";
import { CareerKnowledgeTab } from "@/components/career/career-knowledge-tab";
import { TailoringStudioModal } from "@/components/workspace/tailoring-studio/tailoring-studio-modal";
import { useResumeVariantsStore } from "@/stores/resume-variants-store";
import { useCareerStore } from "@/stores/career-store";
import { useDocumentStore } from "@/stores/document-store";

function emitEvent(event: string, payload: unknown) {
  for (const cb of listeners[event] || []) {
    cb({ payload });
  }
}

describe("Delete confirmations and guarded TailoringStudioModal lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(listeners)) {
      delete listeners[key];
    }

    documentBufferRegistry.clear();
    documentBufferRegistry.loadBuffer(
      "main.typ",
      "= Master Resume\n- Built scalable systems",
    );
    useDocumentStore.setState({
      projectRoot: "/projects/resume",
      files: [
        {
          id: "main.typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/projects/resume/main.typ",
          type: "typst",
        },
      ],
      activeFileId: "main.typ",
    });
  });

  describe("VariantCard delete confirmation", () => {
    const variant: VariantInfo = {
      id: "stripe-staff",
      name: "Stripe Staff Infra",
      status: "applied",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      path: "/projects/.prism/variants/stripe-staff",
      jd: "Distributed systems",
    };

    it("requires explicit confirmation before deleting a variant", async () => {
      const user = userEvent.setup();
      const removeMock = vi.fn(async () => {});
      useResumeVariantsStore.setState({
        activeVariantId: null,
        remove: removeMock,
        switchTo: vi.fn(async () => {}),
      });

      render(
        <VariantCard
          variant={variant}
          onBindJd={vi.fn()}
          onEdit={vi.fn()}
          onTailor={vi.fn()}
          onCompare={vi.fn()}
        />,
      );

      // Open dropdown menu
      const menuTrigger = screen
        .getAllByRole("button")
        .find((b) => b.getAttribute("aria-haspopup") === "menu");
      expect(menuTrigger).toBeDefined();
      await user.click(menuTrigger!);

      await user.click(screen.getByText("Delete Variant"));

      // Dialog opens, remove NOT yet called
      expect(
        await screen.findByText("Delete Resume Variant?"),
      ).toBeInTheDocument();
      expect(removeMock).not.toHaveBeenCalled();

      // Clicking Cancel closes without deleting
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(removeMock).not.toHaveBeenCalled();

      // Re-open and confirm
      await user.click(menuTrigger!);
      await user.click(screen.getByText("Delete Variant"));
      await screen.findByText("Delete Resume Variant?");
      await user.click(screen.getByRole("button", { name: "Delete Variant" }));

      await waitFor(() => {
        expect(removeMock).toHaveBeenCalledWith("stripe-staff");
      });
    });
  });

  describe("CareerDatabaseTab delete confirmations", () => {
    const sampleBlock = createEmptyBlock({
      id: "blk_1",
      title: "Staff Engineer",
      org: "CloudScale",
    });

    const customPersona = {
      ...createEmptyPersona(),
      id: "custom-infra",
      label: "Distributed Systems Lead",
    };

    it("requires confirmation before deleting an experience block", async () => {
      const user = userEvent.setup();
      const removeBlockMock = vi.fn(async () => {});
      useCareerStore.setState({
        careerOpen: true,
        activeTab: "database",
        blocks: [sampleBlock],
        personas: [customPersona],
        selectedBlockId: sampleBlock.id,
        selectedPersonaId: customPersona.id,
        removeBlock: removeBlockMock,
        saving: false,
      });

      render(<CareerDatabaseTab />);

      await user.click(screen.getByRole("button", { name: /^Delete$/i }));
      expect(
        await screen.findByText("Delete Experience Block?"),
      ).toBeInTheDocument();
      expect(removeBlockMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(removeBlockMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: /^Delete$/i }));
      await screen.findByText("Delete Experience Block?");
      await user.click(screen.getByRole("button", { name: "Delete Block" }));

      await waitFor(() => {
        expect(removeBlockMock).toHaveBeenCalledWith("blk_1");
      });
    });

    it("requires confirmation before deleting a custom persona", async () => {
      const user = userEvent.setup();
      const removePersonaMock = vi.fn(async () => {});
      useCareerStore.setState({
        careerOpen: true,
        activeTab: "database",
        blocks: [sampleBlock],
        personas: [customPersona],
        selectedBlockId: sampleBlock.id,
        selectedPersonaId: customPersona.id,
        removePersona: removePersonaMock,
        saving: false,
      });

      render(<CareerDatabaseTab />);

      await user.click(screen.getByRole("button", { name: /Personas/i }));
      await user.click(screen.getByRole("button", { name: /^Delete$/i }));

      expect(await screen.findByText("Delete Persona?")).toBeInTheDocument();
      expect(removePersonaMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Delete Persona" }));
      await waitFor(() => {
        expect(removePersonaMock).toHaveBeenCalledWith("custom-infra");
      });
    });
  });

  describe("CareerKnowledgeTab delete confirmation", () => {
    const kbSource: KbSourceRow = {
      id: "src_arch",
      sourceType: "markdown",
      uri: "/tmp/arch.md",
      title: "Architecture Notes",
      contentHash: "hash1",
      ingestedAt: 1,
      chunkCount: 42,
    };

    it("opens confirmation dialog with embedding impact summary before deleting a source", async () => {
      const user = userEvent.setup();
      listKbSourcesMock.mockResolvedValue([kbSource]);
      listKbChunksMock.mockResolvedValue([]);

      render(<CareerKnowledgeTab />);

      await waitFor(() => {
        expect(screen.getByText("Architecture Notes")).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: "Delete source" }));

      expect(
        await screen.findByText("Delete Knowledge Source?"),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/42 chunks and associated embeddings/i),
      ).toBeInTheDocument();
      expect(deleteKbSourceMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(deleteKbSourceMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Delete source" }));
      await screen.findByText("Delete Knowledge Source?");
      await user.click(screen.getByRole("button", { name: "Delete Source" }));

      await waitFor(() => {
        expect(deleteKbSourceMock).toHaveBeenCalledWith("src_arch");
      });
    });
  });

  describe("TailoringStudioModal guarded dismissal and plain-language copy", () => {
    it("renders zero developer jargon strings in preflight view", () => {
      render(<TailoringStudioModal open={true} onOpenChange={vi.fn()} />);

      expect(screen.getByText("Resume Tailoring Studio")).toBeInTheDocument();
      expect(
        screen.getByText("Strict Metric Preservation"),
      ).toBeInTheDocument();

      const bodyText = document.body.textContent || "";
      expect(bodyText).not.toMatch(/fd 3|checkSafe|Knapsack|Vani|Manvi/);
    });

    it("allows immediate dismissal when idle", async () => {
      const onOpenChange = vi.fn();
      render(<TailoringStudioModal open={true} onOpenChange={onOpenChange} />);

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it("intercepts dismissal during an active run and cancels backend job on confirm", async () => {
      const onOpenChange = vi.fn();
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "manvi_tailor_resume") return new Promise(() => {});
        if (cmd === "manvi_cancel_run") return { success: true };
        return null;
      });

      render(<TailoringStudioModal open={true} onOpenChange={onOpenChange} />);

      await waitFor(() => {
        expect(listeners["vani://tailor-progress"]?.length).toBe(1);
      });

      const jdTextarea = screen.getByPlaceholderText(
        "Paste the full job posting responsibilities, qualifications, and requirements...",
      );
      fireEvent.change(jdTextarea, {
        target: { value: "Staff Distributed Systems Engineer" },
      });
      fireEvent.click(screen.getByText("Launch Tailoring Run"));

      act(() => {
        emitEvent("vani://tailor-progress", {
          runId: "run-guarded-1",
          phase: 2,
          percent: 0.4,
          step: "Selecting career blocks...",
        });
      });

      // Attempt to close via the Dialog close button while running
      const closeBtn = screen.getByRole("button", { name: "Close dialog" });
      fireEvent.click(closeBtn);

      // Should NOT close yet; confirmation dialog should open
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(
        await screen.findByText("Cancel Active Tailoring Run?"),
      ).toBeInTheDocument();

      // Clicking "Keep Running" keeps modal open and does not cancel
      fireEvent.click(screen.getByRole("button", { name: "Keep Running" }));
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(invokeMock).not.toHaveBeenCalledWith(
        "manvi_cancel_run",
        expect.anything(),
      );

      // Listeners remain attached
      expect(listeners["vani://tailor-progress"]?.length).toBe(1);

      // Try closing again and confirm "Cancel Run & Close"
      fireEvent.click(closeBtn);
      await screen.findByText("Cancel Active Tailoring Run?");
      fireEvent.click(
        screen.getByRole("button", { name: "Cancel Run & Close" }),
      );

      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith("manvi_cancel_run", {
          runId: "run-guarded-1",
        });
        expect(onOpenChange).toHaveBeenCalledWith(false);
      });
    });
  });
});
