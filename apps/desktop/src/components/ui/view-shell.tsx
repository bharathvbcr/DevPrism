import type React from "react";
import { createContext, useContext, useId } from "react";
import { cn } from "@/lib/utils";

interface ViewShellContextValue {
  mainId: string;
  headingId: string;
}

const ViewShellContext = createContext<ViewShellContextValue | null>(null);

export function useViewShellIds(): ViewShellContextValue | null {
  return useContext(ViewShellContext);
}

export interface ViewShellProps extends React.ComponentPropsWithRef<"div"> {
  /** Optional custom id for the `<main>` landmark (defaults to a generated id). */
  mainId?: string;
  /** Optional custom id for the top-level `<h1>` heading (defaults to a generated id). */
  headingId?: string;
  /**
   * When provided, renders a visually-hidden-until-focused skip link targeting
   * `<ViewShellMain>` (WCAG 2.2 SC 2.4.1 Bypass Blocks).
   */
  skipToMainLabel?: string | false;
}

/**
 * Shared top-level view container that coordinates landmark ids, an optional
 * skip-to-main link, and top-level `<h1>` semantics (Techniques H101, ARIA11, ARIA13).
 */
export function ViewShell({
  mainId: mainIdProp,
  headingId: headingIdProp,
  skipToMainLabel,
  className,
  children,
  ref,
  ...props
}: ViewShellProps) {
  const generatedMainId = useId();
  const generatedHeadingId = useId();
  const mainId = mainIdProp ?? generatedMainId;
  const headingId = headingIdProp ?? generatedHeadingId;

  return (
    <ViewShellContext.Provider value={{ mainId, headingId }}>
      <div ref={ref} className={className} {...props}>
        {skipToMainLabel ? (
          <a
            href={`#${mainId}`}
            className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[10000] focus:rounded-md focus:bg-background focus:px-3 focus:py-1.5 focus:font-medium focus:text-foreground focus:text-xs focus:shadow-md focus:outline-none focus:ring-2 focus:ring-ring"
          >
            {skipToMainLabel}
          </a>
        ) : null}
        {children}
      </div>
    </ViewShellContext.Provider>
  );
}

export interface ViewShellMainProps
  extends React.ComponentPropsWithRef<"main"> {
  /** Explicit accessible label for `<main>` when not labelled by a heading. */
  label?: string;
  /**
   * Wire `aria-labelledby` on `<main>`: pass `true` to reference the shell's
   * `ViewShellHeading`, or a custom element id string (Technique ARIA13).
   */
  labelledBy?: boolean | string;
  /**
   * Renders a visually-hidden `<h1>` inside `<main>` and automatically wires
   * `aria-labelledby` to it (useful for dense chrome views without a visible header).
   */
  srOnlyHeading?: string;
}

/** Semantic `<main>` landmark paired with `ViewShell`. */
export function ViewShellMain({
  id,
  label,
  labelledBy,
  srOnlyHeading,
  tabIndex,
  className,
  children,
  ref,
  "aria-label": ariaLabelProp,
  "aria-labelledby": ariaLabelledByProp,
  ...props
}: ViewShellMainProps) {
  const ctx = useContext(ViewShellContext);
  const resolvedId = id ?? ctx?.mainId;

  const resolvedLabelledBy =
    ariaLabelledByProp ??
    (srOnlyHeading
      ? ctx?.headingId
      : typeof labelledBy === "string"
        ? labelledBy
        : labelledBy
          ? ctx?.headingId
          : undefined);

  const resolvedLabel = resolvedLabelledBy
    ? undefined
    : (ariaLabelProp ?? label);

  return (
    <main
      ref={ref}
      id={resolvedId}
      tabIndex={tabIndex ?? -1}
      aria-labelledby={resolvedLabelledBy}
      aria-label={resolvedLabel}
      className={cn("outline-none", className)}
      {...props}
    >
      {srOnlyHeading ? (
        <h1 id={ctx?.headingId} className="sr-only">
          {srOnlyHeading}
        </h1>
      ) : null}
      {children}
    </main>
  );
}

export interface ViewShellHeadingProps
  extends React.ComponentPropsWithRef<"h1"> {
  /** Visually hide the heading while keeping it available to screen readers. */
  srOnly?: boolean;
}

/** Top-level `<h1>` heading that automatically binds its id to `ViewShell`. */
export function ViewShellHeading({
  id,
  srOnly = false,
  className,
  ref,
  ...props
}: ViewShellHeadingProps) {
  const ctx = useContext(ViewShellContext);
  return (
    <h1
      ref={ref}
      id={id ?? ctx?.headingId}
      className={cn(srOnly && "sr-only", className)}
      {...props}
    />
  );
}
