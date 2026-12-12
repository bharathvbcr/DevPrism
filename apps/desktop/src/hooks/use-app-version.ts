import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@/lib/runtime/is-tauri";

let cachedAppVersion: string | null = null;

/** Format the sidebar footer brand label without ever rendering a trailing "v". */
export function formatAppVersionLabel(version: string): string {
  const trimmed = version.trim();
  return trimmed ? `DevPrism v${trimmed}` : "DevPrism";
}

/**
 * Safely resolve the desktop app version from Tauri.
 * Returns "" in browser preview mode or if Tauri's getVersion() fails.
 */
export function useAppVersion(): string {
  const inTauri = isTauri();
  const [version, setVersion] = useState<string>(() =>
    inTauri ? (cachedAppVersion ?? "") : "",
  );

  useEffect(() => {
    if (!inTauri) {
      setVersion("");
      return;
    }

    if (cachedAppVersion) {
      setVersion(cachedAppVersion);
      return;
    }

    let cancelled = false;
    void getVersion()
      .then((resolved) => {
        if (cancelled) return;
        const normalized = typeof resolved === "string" ? resolved.trim() : "";
        if (normalized) {
          cachedAppVersion = normalized;
          setVersion(normalized);
        }
      })
      .catch(() => {
        /* version unavailable outside desktop runtime */
      });

    return () => {
      cancelled = true;
    };
  }, [inTauri]);

  return version;
}

/** Reset module cache between unit tests. */
export function resetAppVersionCacheForTesting(): void {
  cachedAppVersion = null;
}
