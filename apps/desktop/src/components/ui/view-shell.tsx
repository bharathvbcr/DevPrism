import * as React from "react";

import { cn } from "@/lib/utils";

export interface ViewShellProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /**
   * Accessible view title rendered as the single top-level `<h1>` heading
   * and linked to the `<main>` landmark via `aria-labelledby` (W3C ARIA11).
   */
  title: string;
  /**
   * When true, renders the `<h1>` visually hidden (`sr-only`) so chrome-dense
   * views (such as the editor workspace) still expose a top-level heading
   * without altering visual layout.
   */
  visuallyHiddenTitle?: boolean;
  /** Optional className applied to the `<h1>` heading element. */
  titleClassName?: string;
  /** Optional header slot rendered above `<main>` when `renderHeader` is not used. */
  header?: React.ReactNode;
  /**
   * Optional render prop for views whose `<header>` visually houses the `<h1>`
   * heading (e.g., alongside a Back button or subtitle). Receives the pre-wired
   * `<h1 id={...}>` element so only one `<h1>` is rendered.
   */
  renderHeader?: (heading: React.ReactNode) => React.ReactNode;
  /** Optional footer or auxiliary slot rendered after `<main>` (e.g., CommandPalette). */
  footer?: React.ReactNode;
  /** Optional className applied to the `<main>` landmark element. */
  mainClassName?: string;
}

/**
 * Shared top-level view landmark shell enforcing a `<main>` landmark and a
 * single `<h1>` heading linked via `aria-labelledby` (W3C Technique ARIA11).
 *
 * @example
 * ```tsx
 * <ViewShell
 *   title="Workspace"
 *   visuallyHiddenTitle
 *   header={<WorkspaceBannerBar />}
 *   mainClassName="flex min-h-0 flex-1 flex-row"
 *   footer={<CommandPalette />}
 * >
 *   {children}
 * </ViewShell>
 * ```
 */
const ViewShell = React.forwardRef<HTMLDivElement, ViewShellProps>(
  (
    {
      title,
      visuallyHiddenTitle = false,
      titleClassName,
      header,
      renderHeader,
      footer,
      mainClassName,
      className,
      children,
      ...props
    },
    ref,
  ) => {
    const headingId = React.useId();
    const heading = (
      <h1
        id={headingId}
        data-slot="view-shell-heading"
        className={cn(
          visuallyHiddenTitle
            ? "sr-only"
            : "font-semibold text-lg leading-none",
          titleClassName,
        )}
      >
        {title}
      </h1>
    );

    return (
      <div
        ref={ref}
        data-slot="view-shell"
        className={cn("flex h-full flex-col", className)}
        {...props}
      >
        {renderHeader ? renderHeader(heading) : header}
        <main
          data-slot="view-shell-main"
          aria-labelledby={headingId}
          className={cn("min-h-0 flex-1", mainClassName)}
        >
          {!renderHeader && heading}
          {children}
        </main>
        {footer}
      </div>
    );
  },
);
ViewShell.displayName = "ViewShell";

export { ViewShell };
