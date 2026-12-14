import { isTauri } from "@/lib/runtime/is-tauri";
import {
  deriveProjectNameFromGitUrl,
  validateGitBranch,
  validateGitUrl,
  type ImportedProject,
} from "@/lib/browser-project/constants";
import {
  cloneGitRepositoryInBrowser,
  importLooseFiles,
  importZipFile,
} from "@/lib/browser-project/import";
import {
  pickBrowserFile,
  pickProjectFolder,
  pickProjectFiles,
  saveProjectFile,
} from "@/lib/platform-dialog";

export {
  deriveProjectNameFromGitUrl,
  pickBrowserFile,
  pickProjectFolder,
  pickProjectFiles,
  saveProjectFile,
  validateGitBranch,
  validateGitUrl,
};

export async function importZipProject(
  zipPath: string,
): Promise<ImportedProject> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ImportedProject>("import_zip_project", { zipPath });
}

export async function importLooseProjectPaths(
  paths: string[],
): Promise<ImportedProject> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ImportedProject>("import_loose_files", { paths });
}

export async function cloneGitProject(options: {
  url: string;
  branch?: string;
  projectName?: string;
}): Promise<ImportedProject> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ImportedProject>("clone_git_project", {
      url: options.url,
      branch: options.branch?.trim() ? options.branch.trim() : null,
      projectName: options.projectName?.trim()
        ? options.projectName.trim()
        : null,
    });
  }
  return cloneGitRepositoryInBrowser(options);
}

export async function importZipFromFile(file: File): Promise<ImportedProject> {
  if (isTauri()) {
    throw new Error(
      "Use importZipProject with a file path in the desktop app.",
    );
  }
  return importZipFile(file);
}

export async function importLooseFromFiles(
  files: Array<File | { file: File; relativePath: string }>,
): Promise<ImportedProject> {
  return importLooseFiles(files);
}

export type { ImportedProject };
