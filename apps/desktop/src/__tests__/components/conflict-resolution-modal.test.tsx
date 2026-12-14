import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { ConflictResolutionModal } from "@/components/workspace/conflict-resolution-modal";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";

function makeConflictedFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "main.tex",
    name: "main.tex",
    relativePath: "main.tex",
    absolutePath: "/project/main.tex",
    type: "tex",
    content:
      "\\begin{abstract}\nWe propose a fast solver for PDEs.\n\\end{abstract}",
    isDirty: true,
    diskMtimeMs: 1000,
    diskSha256: "base-sha",
    conflict: {
      diskContent:
        "\\begin{abstract}\nWe propose a scalable solver for PDEs.\n\\end{abstract}",
      diskMtimeMs: 2000,
      diskSha256: "disk-sha",
      detectedAt: 2000,
    },
    ...overrides,
  };
}

describe("ConflictResolutionModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "write_file_if_unmodified") {
        return { mtime_ms: 3000, sha256: "written-sha" };
      }
      return undefined;
    });

    useDocumentStore.setState({
      projectRoot: "/project",
      files: [
        makeConflictedFile(),
        makeConflictedFile({
          id: "refs.bib",
          name: "refs.bib",
          relativePath: "refs.bib",
          absolutePath: "/project/refs.bib",
          type: "bib",
          content: "@article{vance2024,\n  year = {2024},\n}",
          conflict: {
            diskContent: "@article{vance2024,\n  year = {2025},\n}",
            diskMtimeMs: 2100,
            diskSha256: "bib-disk-sha",
            detectedAt: 2100,
          },
        }),
      ],
      activeFileId: "main.tex",
      conflictModalOpen: true,
      pendingCloseAction: null,
    });
  });

  it("renders multi-file conflict queue and synchronized side-by-side diff headers", () => {
    render(<ConflictResolutionModal />);

    expect(
      screen.getByText("Resolve External File Conflicts"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("2 files changed on disk while autosave was paused"),
    ).toBeInTheDocument();
    expect(screen.getByText("Conflicted Files (2)")).toBeInTheDocument();
    expect(screen.getByText("main.tex")).toBeInTheDocument();
    expect(screen.getByText("refs.bib")).toBeInTheDocument();
    expect(screen.getByText("Your Unsaved Edits")).toBeInTheDocument();
    expect(screen.getByText("On Disk (External)")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Save Copy" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Accept Disk Version" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Overwrite Disk with Mine" }),
    ).toBeInTheDocument();
  });

  it("switches diff preview when clicking another conflicted file", async () => {
    const user = userEvent.setup();
    render(<ConflictResolutionModal />);

    await user.click(screen.getByRole("button", { name: /refs\.bib/i }));

    expect(screen.getAllByText(/vance2024/)).toHaveLength(2);
  });

  it("resolves conflict via Overwrite Disk with Mine and advances to next file", async () => {
    const user = userEvent.setup();
    render(<ConflictResolutionModal />);

    await user.click(
      screen.getByRole("button", { name: "Overwrite Disk with Mine" }),
    );

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.objectContaining({
          path: "/project/main.tex",
          force: true,
        }),
      );
    });

    const mainFile = useDocumentStore
      .getState()
      .files.find((f) => f.id === "main.tex")!;
    expect(mainFile.conflict).toBeNull();
    expect(mainFile.isDirty).toBe(false);
    // Modal stays open for the second conflicted file (refs.bib).
    expect(useDocumentStore.getState().conflictModalOpen).toBe(true);
  });

  it("resolves conflict via Accept Disk Version", async () => {
    const user = userEvent.setup();
    render(<ConflictResolutionModal />);

    await user.click(
      screen.getByRole("button", { name: "Accept Disk Version" }),
    );

    await waitFor(() => {
      const mainFile = useDocumentStore
        .getState()
        .files.find((f) => f.id === "main.tex")!;
      expect(mainFile.conflict).toBeNull();
      expect(mainFile.isDirty).toBe(false);
      expect(mainFile.content).toContain("scalable solver");
    });
  });

  it("resolves conflict via Save Copy and adds copy file to store", async () => {
    const user = userEvent.setup();
    render(<ConflictResolutionModal />);

    await user.click(screen.getByRole("button", { name: "Save Copy" }));

    await waitFor(() => {
      const files = useDocumentStore.getState().files;
      const mainFile = files.find((f) => f.id === "main.tex")!;
      const copyFile = files.find((f) =>
        f.relativePath.includes("main.conflict-copy"),
      );
      expect(mainFile.conflict).toBeNull();
      expect(mainFile.content).toContain("scalable solver");
      expect(copyFile).toBeDefined();
      expect(copyFile?.content).toContain("fast solver");
    });
  });
});
