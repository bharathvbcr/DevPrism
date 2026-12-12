import type * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Visual keyboard shortcut hint rendered inside buttons or controls.
 * Sets `aria-hidden="true"` by default so shortcut text (e.g. "⌘Y") does not
 * pollute the parent control's accessible name (WCAG 2.2 SC 2.5.3).
 */
function KbdHint({
  className,
  "aria-hidden": ariaHidden = true,
  ...props
}: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd-hint"
      aria-hidden={ariaHidden}
      className={cn("font-mono text-[10px]", className)}
      {...props}
    />
  );
}

export { KbdHint };
