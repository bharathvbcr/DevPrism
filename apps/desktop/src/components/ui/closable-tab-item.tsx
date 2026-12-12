import type React from "react";
import { XIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ClosableTabItemProps
  extends Omit<React.ComponentPropsWithRef<"div">, "children"> {
  /**
   * Custom tab trigger element (e.g., Radix `TabsPrimitive.Trigger`).
   * When omitted, renders a native `<button type="button" role="tab">` using
   * `triggerProps` and `children`.
   */
  trigger?: React.ReactElement;
  /** Props forwarded to the default `<button role="tab">` when `trigger` is omitted. */
  triggerProps?: React.ComponentPropsWithRef<"button">;
  /** Content rendered inside the default `<button role="tab">` when `trigger` is omitted. */
  children?: React.ReactNode;
  /** Selection state applied to the default `<button role="tab">`'s `aria-selected`. */
  isActive?: boolean;
  /** Accessible label for the close button (e.g., `Close main.tex`, Technique ARIA14). */
  closeLabel: string;
  /** Click handler for the sibling close button. */
  onClose?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** Whether to render the close button. Defaults to `Boolean(onClose)`. */
  closable?: boolean;
  /**
   * Optional visual indicator displayed in the close-button slot (e.g., unsaved
   * dot) that sits behind the `absolute inset-0` close button.
   */
  closeSlotIndicator?: React.ReactNode;
  /** Additional classes merged onto the sibling close `<button>`. */
  closeButtonClassName?: string;
}

/**
 * Accessible closable tab primitive (Techniques G108, ARIA14, C42).
 *
 * Places the `role="tab"` trigger and a sibling 24x24px (`size-6 min-h-6 min-w-6`)
 * close `<button>` inside a non-interactive `<div>` wrapper so interactive
 * controls are never nested inside `role="tab"`.
 */
export function ClosableTabItem({
  trigger,
  triggerProps,
  children,
  isActive = false,
  closeLabel,
  onClose,
  closable = Boolean(onClose),
  closeSlotIndicator,
  closeButtonClassName,
  className,
  ref,
  ...props
}: ClosableTabItemProps) {
  const {
    className: triggerClassName,
    type: triggerType,
    ...restTriggerProps
  } = triggerProps ?? {};

  const closeButton =
    closable && onClose ? (
      <button
        type="button"
        aria-label={closeLabel}
        onClick={(e) => {
          e.stopPropagation();
          onClose(e);
        }}
        className={cn(
          "flex size-6 min-h-6 min-w-6 shrink-0 items-center justify-center rounded-sm transition-opacity focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2",
          closeSlotIndicator && "absolute inset-0",
          closeButtonClassName,
        )}
      >
        <XIcon className="size-3" />
      </button>
    ) : null;

  return (
    <div
      ref={ref}
      className={cn(
        "group relative flex items-center transition-colors",
        className,
      )}
      {...props}
    >
      {trigger ?? (
        <button
          type={triggerType ?? "button"}
          role="tab"
          aria-selected={isActive}
          className={cn(
            "flex min-w-0 flex-1 items-center text-left focus-visible:outline-none focus-visible:ring-2",
            triggerClassName,
          )}
          {...restTriggerProps}
        >
          {children}
        </button>
      )}

      {closeSlotIndicator || closeButton ? (
        closeSlotIndicator ? (
          <div className="relative flex size-6 min-h-6 min-w-6 shrink-0 items-center justify-center">
            {closeSlotIndicator}
            {closeButton}
          </div>
        ) : (
          closeButton
        )
      ) : null}
    </div>
  );
}
