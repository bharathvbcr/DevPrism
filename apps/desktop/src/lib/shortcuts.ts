export interface FormatModShortcutOptions {
  shift?: boolean;
  platform?: string;
}

export function isMacPlatform(platform?: string): boolean {
  const resolved =
    platform ?? (typeof navigator !== "undefined" ? navigator.platform : "");
  return /^Mac/i.test(resolved);
}

/**
 * Formats a primary-modifier keyboard shortcut for the current OS.
 * Renders `⌘Y` / `⌘⇧J` on macOS and `Ctrl+Y` / `Ctrl+Shift+J` on Windows/Linux.
 */
export function formatModShortcut(
  key: string,
  options?: FormatModShortcutOptions,
): string {
  const isMac = isMacPlatform(options?.platform);
  if (isMac) {
    return `${options?.shift ? "⌘⇧" : "⌘"}${key}`;
  }
  return `${options?.shift ? "Ctrl+Shift+" : "Ctrl+"}${key}`;
}
