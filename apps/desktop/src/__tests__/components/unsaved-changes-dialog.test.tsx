import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { UnsavedChangesDialog } from "@/components/workspace/unsaved-changes-dialog";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "main.tex",
    name: "main.tex",
    relativePath: "main.tex",
    absolutePath: "/project/main.tex",
    type: "tex",
    content: "unsaved draft",
    isDirty: true,
    diskMtimeMs: 1000,
    diskSha256: "base-sha",
    conflict: null,
    ...overrides,
  };
}

describe("UnsavedChangesDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "write_file_if_unmodified") {
        return { mtime_ms: 2000, sha256: "saved-sha" };
      }
      return undefined;
    });

    useDocumentStore.setState({
      projectRoot: "/project",
      files: [makeFile()],
      activeFileId: "main.tex",
      conflictModalOpen: false,
      pendingCloseAction: "window",
    });
  });

  it("saves dirty files and invokes confirm_window_close on Save & Close", async () => {
    const user = userEvent.setup();
    render(<UnsavedChangesDialog />);

    expect(screen.getByText("Unsaved Changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "write_file_if_unmodified",
        expect.objectContaining({
          path: "/project/main.tex",
          content: "unsaved draft",
          force: false,
        }),
      );
      expect(invoke).toHaveBeenCalledWith("confirm_window_close");
    });
  });

  it("invokes confirm_window_close without writing on Discard & Close", async () => {
    const user = userEvent.setup();
    render(<UnsavedChangesDialog />);

    await user.click(screen.getByRole("button", { name: "Discard & Close" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("confirm_window_close");
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "write_file_if_unmodified",
      expect.anything(),
    );
  });

  it("aborts close and opens conflict modal if Save & Close hits a WriteConflict", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "write_file_if_unmodified") {
        throw {
          kind: "write_conflict",
          disk_content: "external change",
          disk_mtime_ms: 9999,
          disk_sha256: "external-sha",
        };
      }
      return undefined;
    });

    const user = userEvent.setup();
    render(<UnsavedChangesDialog />);

    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    await waitFor(() => {
      expect(useDocumentStore.getState().conflictModalOpen).toBe(true);
      expect(useDocumentStore.getState().pendingCloseAction).toBeNull();
    });
    expect(invoke).not.toHaveBeenCalledWith("confirm_window_close");
  });

  it("offers Resolve Conflicts instead of Save & Close when conflicts exist", async () => {
    useDocumentStore.setState({
      files: [
        makeFile({
          conflict: {
            diskContent: "disk version",
            diskMtimeMs: 2000,
            diskSha256: "disk-sha",
            detectedAt: 2000,
          },
        }),
      ],
      pendingCloseAction: "project",
    });

    const user = userEvent.setup();
    render(<UnsavedChangesDialog />);

    expect(screen.getByText("Unresolved File Conflicts")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Save & Close" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Resolve Conflicts" }));
    expect(useDocumentStore.getState().conflictModalOpen).toBe(true);
    expect(useDocumentStore.getState().pendingCloseAction).toBeNull();
  });
});
