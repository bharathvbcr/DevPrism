import * as React from "react";

import { cn } from "@/lib/utils";

export interface FocusableViewportProps
  extends React.HTMLAttributes<HTMLDivElement> {
  /**
   * Tab order for the viewport container. Defaults to `0` so keyboard users can
   * reach zoomed/scrollable document and image viewports via Tab while keeping
   * programmatic `.focus()` support intact.
   */
  tabIndex?: number;
}

/**
 * Shared focusable viewport container with a visible inset focus ring
 * (`focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset`)
 * per WCAG 2.2 SC 2.4.7 / W3C Techniques G149 & G195.
 *
 * Preserves forwarded refs, pointer handlers (crop/capture/pan), and custom
 * data attributes (such as `data-local-zoom-shortcuts`).
 *
 * @example
 * ```tsx
 * <FocusableViewport
 *   ref={containerRef}
 *   aria-label="PDF document preview"
 *   className="min-h-0 flex-1 overflow-auto"
 * >
 *   {pages}
 * </FocusableViewport>
 * ```
 */
const FocusableViewport = React.forwardRef<
  HTMLDivElement,
  FocusableViewportProps
>(({ className, tabIndex = 0, ...props }, ref) => (
  <div
    ref={ref}
    tabIndex={tabIndex}
    data-slot="focusable-viewport"
    className={cn(
      "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
      className,
    )}
    {...props}
  />
));
FocusableViewport.displayName = "FocusableViewport";

export { FocusableViewport };
