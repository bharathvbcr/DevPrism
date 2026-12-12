import { beforeEach, describe, expect, it } from "vitest";
import {
  isSecondarySidebarSection,
  isSidebarSection,
  readStoredSidebarSection,
  SIDEBAR_SECTION_IDS,
  SIDEBAR_SECTION_STORAGE_KEY,
  useWorkspaceNavigationStore,
} from "@/stores/workspace-navigation-store";

describe("useWorkspaceNavigationStore", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceNavigationStore.setState({
      activeSection: "files",
      lastSecondarySection: "bibliography",
      sidebarCollapsed: false,
      problemsDockOpen: false,
    });
  });

  it("exposes all 7 sidebar sections and classifies secondary sections accurately", () => {
    expect(SIDEBAR_SECTION_IDS).toEqual([
      "files",
      "outline",
      "resume-organizer",
      "bibliography",
      "zotero",
      "comments",
      "environment",
    ]);

    expect(isSidebarSection("bibliography")).toBe(true);
    expect(isSidebarSection("invalid")).toBe(false);

    expect(isSecondarySidebarSection("files")).toBe(false);
    expect(isSecondarySidebarSection("outline")).toBe(false);
    expect(isSecondarySidebarSection("resume-organizer")).toBe(false);
    expect(isSecondarySidebarSection("bibliography")).toBe(true);
    expect(isSecondarySidebarSection("zotero")).toBe(true);
    expect(isSecondarySidebarSection("comments")).toBe(true);
    expect(isSecondarySidebarSection("environment")).toBe(true);
  });

  it("persists activeSection to localStorage and reads stored values safely", () => {
    for (const section of SIDEBAR_SECTION_IDS) {
      useWorkspaceNavigationStore.getState().setActiveSection(section);
      expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
        section,
      );
      expect(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY)).toBe(section);
      expect(readStoredSidebarSection()).toBe(section);
    }

    localStorage.setItem(SIDEBAR_SECTION_STORAGE_KEY, "nonexistent");
    expect(readStoredSidebarSection()).toBe("files");
  });

  it("tracks lastSecondarySection across primary section switches", () => {
    useWorkspaceNavigationStore.getState().setActiveSection("comments");
    expect(useWorkspaceNavigationStore.getState().lastSecondarySection).toBe(
      "comments",
    );

    useWorkspaceNavigationStore.getState().setActiveSection("outline");
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "outline",
    );
    expect(useWorkspaceNavigationStore.getState().lastSecondarySection).toBe(
      "comments",
    );
  });

  it("toggles problemsDockOpen independently of activeSection and sidebarCollapsed", () => {
    useWorkspaceNavigationStore.getState().setActiveSection("bibliography");
    useWorkspaceNavigationStore.getState().setSidebarCollapsed(true);

    useWorkspaceNavigationStore.getState().toggleProblemsDock();
    expect(useWorkspaceNavigationStore.getState().problemsDockOpen).toBe(true);
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "bibliography",
    );
    expect(useWorkspaceNavigationStore.getState().sidebarCollapsed).toBe(true);

    useWorkspaceNavigationStore.getState().setProblemsDockOpen(false);
    expect(useWorkspaceNavigationStore.getState().problemsDockOpen).toBe(false);
    expect(useWorkspaceNavigationStore.getState().activeSection).toBe(
      "bibliography",
    );
  });

  it("openSection sets activeSection and expands the sidebar", () => {
    useWorkspaceNavigationStore.getState().setSidebarCollapsed(true);
    useWorkspaceNavigationStore.getState().openSection("zotero");

    const state = useWorkspaceNavigationStore.getState();
    expect(state.activeSection).toBe("zotero");
    expect(state.lastSecondarySection).toBe("zotero");
    expect(state.sidebarCollapsed).toBe(false);
  });
});
