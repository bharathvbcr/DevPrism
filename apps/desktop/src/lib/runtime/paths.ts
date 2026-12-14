import { homeDir, tempDir } from "@tauri-apps/api/path";
import { OPFS_SCHEME } from "@/lib/browser-project/constants";
import { createDirectory, join } from "@/lib/tauri/fs";
import { isTauri } from "./is-tauri";

/**
 * Resolve the default parent folder for new projects.
 *
 * - In Tauri desktop: `<home>/Documents/DevPrism` (created if missing).
 * - In browser preview: `opfs://` (in-browser Origin Private File System).
 */
export async function getDefaultProjectFolder(): Promise<string> {
  if (!isTauri()) {
    return OPFS_SCHEME;
  }
  const home = await homeDir();
  const dir = await join(home, "Documents", "DevPrism");
  await createDirectory(dir).catch(() => {});
  return dir;
}

/**
 * Runtime-safe wrapper around Tauri's `tempDir()`.
 */
export async function getTempDir(): Promise<string> {
  if (!isTauri()) {
    throw new Error(
      "Temporary OS directory is only available in desktop mode.",
    );
  }
  return tempDir();
}
