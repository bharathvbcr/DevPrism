/** Home-screen flows (project picker) that onboarding can hand off to. */

import {
  type SettingsDetailSection,
  useSpacesStore,
} from "@/stores/spaces-store";

export type { SettingsDetailSection };

export const OPEN_PROJECT_WIZARD_EVENT = "devprism:open-project-wizard";

export type ProjectWizardLaunchMode = "template" | "scratch";

export function dispatchOpenProjectWizard(
  mode: ProjectWizardLaunchMode = "template",

  options?: { fromOnboarding?: boolean },
) {
  window.dispatchEvent(
    new CustomEvent(OPEN_PROJECT_WIZARD_EVENT, {
      detail: { mode, fromOnboarding: options?.fromOnboarding ?? false },
    }),
  );
}

/** Open the root Settings modal overlay, optionally focused on a detail section. */
export function dispatchOpenSettings(section?: SettingsDetailSection) {
  useSpacesStore.getState().openSettingsModal(section);
}
