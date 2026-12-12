import * as React from "react";

import { cn } from "@/lib/utils";

const Card = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      "rounded-lg border border-border bg-card text-card-foreground shadow-sm transition-colors",
      className,
    )}
    {...props}
  />
));
Card.displayName = "Card";

const CardHeader = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("flex flex-col gap-1 p-4", className)}
    {...props}
  />
));
CardHeader.displayName = "CardHeader";

const CardTitle = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      "font-semibold text-sm leading-none tracking-tight",
      className,
    )}
    {...props}
  />
));
CardTitle.displayName = "CardTitle";

const CardDescription = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("text-muted-foreground text-xs", className)}
    {...props}
  />
));
CardDescription.displayName = "CardDescription";

const CardContent = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn("p-4 pt-0", className)} {...props} />
));
CardContent.displayName = "CardContent";

const CardFooter = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("flex items-center gap-2 p-4 pt-0", className)}
    {...props}
  />
));
CardFooter.displayName = "CardFooter";

export interface InteractiveCardProps
  extends React.HTMLAttributes<HTMLDivElement> {
  /** Highlights the card as the currently active/selected item. */
  active?: boolean;
}

/**
 * Accessible selectable card container implementing the stretched-button pattern
 * (W3C Technique G202).
 *
 * Compose with {@link InteractiveCardTrigger} for the primary card activation
 * `<button type="button">` and {@link InteractiveCardActions} for elevated
 * secondary controls so nested buttons never sit inside another `<button>`.
 *
 * @example
 * ```tsx
 * <InteractiveCard active={isActive}>
 *   <div className="flex items-start justify-between gap-2">
 *     <InteractiveCardTrigger onClick={onSelect} aria-current={isActive ? "true" : undefined}>
 *       Master Resume
 *     </InteractiveCardTrigger>
 *     <InteractiveCardActions>
 *       <Button size="sm" onClick={onTailor}>Tailor</Button>
 *     </InteractiveCardActions>
 *   </div>
 * </InteractiveCard>
 * ```
 */
const InteractiveCard = React.forwardRef<HTMLDivElement, InteractiveCardProps>(
  ({ active = false, className, ...props }, ref) => (
    <div
      ref={ref}
      data-slot="interactive-card"
      data-active={active ? "true" : "false"}
      className={cn(
        "group relative flex flex-col gap-2 rounded-lg border p-3 transition-all has-[[data-slot=interactive-card-trigger]:focus-visible]:border-ring has-[[data-slot=interactive-card-trigger]:focus-visible]:ring-[3px] has-[[data-slot=interactive-card-trigger]:focus-visible]:ring-ring/50",
        active
          ? "border-primary bg-primary/5 shadow-xs"
          : "border-border bg-card hover:border-primary/50 hover:bg-muted/40",
        className,
      )}
      {...props}
    />
  ),
);
InteractiveCard.displayName = "InteractiveCard";

export type InteractiveCardTriggerProps = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "type"
> & {
  type?: "button";
};

/**
 * Primary `<button type="button">` slot inside {@link InteractiveCard}.
 *
 * Stretches an invisible hit target across the entire card via `after:inset-0`
 * while keeping keyboard focus, `Enter`/`Space` activation, and screen reader
 * announcements on a native button element.
 */
const InteractiveCardTrigger = React.forwardRef<
  HTMLButtonElement,
  InteractiveCardTriggerProps
>(({ className, type = "button", ...props }, ref) => (
  <button
    ref={ref}
    type={type}
    data-slot="interactive-card-trigger"
    className={cn(
      "cursor-pointer rounded-xs text-left outline-none after:absolute after:inset-0 after:z-0 after:rounded-[inherit] after:content-[''] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
      className,
    )}
    {...props}
  />
));
InteractiveCardTrigger.displayName = "InteractiveCardTrigger";

/**
 * Elevated action slot inside {@link InteractiveCard} (`relative z-10`).
 *
 * Keeps secondary buttons, menus, and badges stacked above the stretched
 * {@link InteractiveCardTrigger} hit area so they activate independently.
 */
const InteractiveCardActions = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="interactive-card-actions"
    className={cn("relative z-10 flex shrink-0 items-center gap-1", className)}
    {...props}
  />
));
InteractiveCardActions.displayName = "InteractiveCardActions";

export {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
  InteractiveCard,
  InteractiveCardTrigger,
  InteractiveCardActions,
};
