import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWizard } from "@/components/project-wizard";
import { isTauri } from "@/lib/runtime/is-tauri";

vi.mock("@/lib/platform-dialog", () => ({
  pickProjectFolder: vi.fn().mockResolvedValue("fsa://picked-folder-id"),
  pickProjectFiles: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/components/wizard-setup-checklist", () => ({
  WizardSetupChecklist: () => null,
}));

describe("ProjectWizard in browser preview mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
  });

  afterEach(() => {
    vi.mocked(isTauri).mockReturnValue(true);
  });

  it("renders visible storage selector defaulted to In-browser storage and enables Create Project when a name is entered", () => {
    render(<ProjectWizard mode="scratch" onBack={vi.fn()} />);

    const tablist = screen.getByRole("tablist", { name: "Storage location" });
    expect(tablist).toBeTruthy();

    const opfsTab = screen.getByRole("tab", { name: "In-browser storage" });
    const fsaTab = screen.getByRole("tab", { name: "Linked folder" });
    expect(opfsTab.getAttribute("aria-selected")).toBe("true");
    expect(fsaTab.getAttribute("aria-selected")).toBe("false");

    const nameInput = screen.getByPlaceholderText("e.g., flashvid-paper");
    fireEvent.change(nameInput, { target: { value: "my-test-paper" } });

    expect(screen.getByText("opfs://my-test-paper")).toBeTruthy();
    expect(screen.getByText("Saved in this browser")).toBeTruthy();

    const createBtn = screen.getByRole("button", { name: "Create Project" });
    expect((createBtn as HTMLButtonElement).disabled).toBe(false);

    // Switching to Linked folder disables Create Project until a folder is picked
    fireEvent.click(fsaTab);
    expect(fsaTab.getAttribute("aria-selected")).toBe("true");
    expect((createBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Choose" })).toBeTruthy();

    // Switching back to In-browser storage re-enables Create Project immediately
    fireEvent.click(opfsTab);
    expect((createBtn as HTMLButtonElement).disabled).toBe(false);
  });
});
