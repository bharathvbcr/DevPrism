import { useState } from "react";
import { InlineBanner } from "@/components/ui/inline-banner";
import { isTauri } from "@/lib/runtime/is-tauri";

const DISMISS_KEY = "devprism-browser-preview-banner-dismissed";

function readDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

function persistDismissed(): void {
  try {
    sessionStorage.setItem(DISMISS_KEY, "1");
  } catch {
    /* sessionStorage unavailable */
  }
}

export function BrowserPreviewBanner() {
  const [dismissed, setDismissed] = useState(readDismissed);

  if (isTauri() || dismissed) return null;

  return (
    <InlineBanner
      kind="info"
      title="Browser preview mode"
      message="Projects open from in-browser storage or a linked folder. LaTeX compile, native AI, and some file dialogs need the desktop app (bun run dev:desktop)."
      onDismiss={() => {
        persistDismissed();
        setDismissed(true);
      }}
    />
  );
}
