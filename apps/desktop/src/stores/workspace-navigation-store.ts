import { create } from "zustand";

export type SidebarSection =
  | "files"
  | "outline"
  | "resume-organizer"
  | "bibliography"
  | "zotero"
  | "comments"
  | "environment";

export type SecondarySidebarSection =
  | "bibliography"
  | "zotero"
  | "comments"
  | "environment";

export const SIDEBAR_SECTION_IDS: readonly SidebarSection[] = [
  "files",
  "outline",
  "resume-organizer",
  "bibliography",
  "zotero",
  "comments",
  "environment",
] as const;

export const SECONDARY_SIDEBAR_SECTIONS: readonly SecondarySidebarSection[] = [
  "bibliography",
  "zotero",
  "comments",
  "environment",
] as const;

export const SIDEBAR_SECTION_LABELS: Record<SidebarSection, string> = {
  files: "Files",
  outline: "Outline",
  "resume-organizer": "Resume Organizer",
  bibliography: "BibTeX",
  zotero: "Zotero",
  comments: "Comments",
  environment: "Environment",
};

export const SIDEBAR_SECTION_STORAGE_KEY = "devprism.sidebarSection";

export function isSidebarSection(value: unknown): value is SidebarSection {
  return (
    typeof value === "string" &&
    (SIDEBAR_SECTION_IDS as readonly string[]).includes(value)
  );
}

export function isSecondarySidebarSection(
  section: SidebarSection,
): section is SecondarySidebarSection {
  return (SECONDARY_SIDEBAR_SECTIONS as readonly string[]).includes(section);
}

export function readStoredSidebarSection(): SidebarSection {
  try {
    const saved = localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY);
    if (isSidebarSection(saved)) {
      return saved;
    }
  } catch {
    // localStorage unavailable — fall back to default
  }
  return "files";
}

function writeStoredSidebarSection(section: SidebarSection): void {
  try {
    localStorage.setItem(SIDEBAR_SECTION_STORAGE_KEY, section);
  } catch {
    // ignore persistence failures
  }
}

export interface WorkspaceNavigationState {
  activeSection: SidebarSection;
  lastSecondarySection: SecondarySidebarSection;
  sidebarCollapsed: boolean;
  problemsDockOpen: boolean;
  rawLogDrawerOpen: boolean;
  setActiveSection: (section: SidebarSection) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setProblemsDockOpen: (open: boolean) => void;
  toggleProblemsDock: () => void;
  setRawLogDrawerOpen: (open: boolean) => void;
  toggleRawLogDrawer: () => void;
  openSection: (section: SidebarSection) => void;
}

const initialSection = readStoredSidebarSection();

export const useWorkspaceNavigationStore = create<WorkspaceNavigationState>()(
  (set) => ({
    activeSection: initialSection,
    lastSecondarySection: isSecondarySidebarSection(initialSection)
      ? initialSection
      : "bibliography",
    sidebarCollapsed: false,
    problemsDockOpen: false,
    rawLogDrawerOpen: false,

    setActiveSection: (section) => {
      writeStoredSidebarSection(section);
      set((state) => ({
        activeSection: section,
        lastSecondarySection: isSecondarySidebarSection(section)
          ? section
          : state.lastSecondarySection,
      }));
    },

    setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),

    setProblemsDockOpen: (open) => set({ problemsDockOpen: open }),

    toggleProblemsDock: () =>
      set((state) => ({ problemsDockOpen: !state.problemsDockOpen })),

    setRawLogDrawerOpen: (open) => set({ rawLogDrawerOpen: open }),

    toggleRawLogDrawer: () =>
      set((state) => ({ rawLogDrawerOpen: !state.rawLogDrawerOpen })),

    openSection: (section) => {
      writeStoredSidebarSection(section);
      set((state) => ({
        activeSection: section,
        lastSecondarySection: isSecondarySidebarSection(section)
          ? section
          : state.lastSecondarySection,
        sidebarCollapsed: false,
      }));
    },
  }),
);
