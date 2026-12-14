import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauri } from "./is-tauri";

/**
 * Runtime-safe wrapper around `getCurrentWebview().setZoom(...)`.
 * No-ops in browser preview where Tauri's webview API is unavailable.
 */
export async function setWebviewZoom(zoom: number): Promise<void> {
  if (!isTauri()) return;
  await getCurrentWebview().setZoom(zoom);
}
