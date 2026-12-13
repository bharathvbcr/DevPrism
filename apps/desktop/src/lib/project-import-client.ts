import { isTauri } from "@/lib/runtime/is-tauri";
import type {
  ImportedProject,
  ZipProjectInspection,
} from "@/lib/browser-project/constants";
import {
  importLooseFiles,
  importZipFile,
  inspectZipFile,
} from "@/lib/browser-project/import";
import {
  pickProjectFolder,
  pickProjectFiles,
  saveProjectFile,
} from "@/lib/platform-dialog";

export { pickProjectFolder, pickProjectFiles, saveProjectFile };

export async function inspectZipProject(
  zipPath: string,
): Promise<ZipProjectInspection> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ZipProjectInspection>("inspect_zip_project", { zipPath });
}

export async function inspectZipFromFile(
  file: File,
): Promise<ZipProjectInspection> {
  if (isTauri()) {
    throw new Error(
      "Use inspectZipProject with a file path in the desktop app.",
    );
  }
  return inspectZipFile(file);
}

export async function importZipProject(
  zipPath: string,
  projectName?: string,
): Promise<ImportedProject> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ImportedProject>("import_zip_project", {
    zipPath,
    projectName: projectName?.trim() || undefined,
  });
}

export async function importLooseProjectPaths(
  paths: string[],
  projectName?: string,
): Promise<ImportedProject> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ImportedProject>("import_loose_files", {
    paths,
    projectName: projectName?.trim() || undefined,
  });
}

export async function cloneGitProject(options: {
  url: string;
  branch?: string;
  projectName?: string;
}): Promise<ImportedProject> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ImportedProject>("clone_git_project", {
    url: options.url,
    branch: options.branch?.trim() || undefined,
    projectName: options.projectName?.trim() || undefined,
  });
}

export async function importZipFromFile(
  file: File,
  projectName?: string,
): Promise<ImportedProject> {
  if (isTauri()) {
    throw new Error(
      "Use importZipProject with a file path in the desktop app.",
    );
  }
  return importZipFile(file, projectName);
}

export async function importLooseFromFiles(
  files: Array<File | { file: File; relativePath: string }>,
  projectName?: string,
): Promise<ImportedProject> {
  return importLooseFiles(files, projectName);
}

export type { ImportedProject, ZipProjectInspection };
