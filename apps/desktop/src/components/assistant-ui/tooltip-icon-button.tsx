import type { VariantProps } from "class-variance-authority";
import { type ComponentPropsWithRef, forwardRef } from "react";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button, type buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type TooltipIconButtonProps = ComponentPropsWithRef<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    tooltip: string;
    side?: "top" | "bottom" | "left" | "right";
  };

export const TooltipIconButton = forwardRef<
  HTMLButtonElement,
  TooltipIconButtonProps
>(
  (
    {
      children,
      tooltip,
      side = "bottom",
      className,
      variant = "ghost",
      size = "icon",
      asChild,
      ...rest
    },
    ref,
  ) => {
    const ariaLabel =
      typeof rest["aria-label"] === "string" ? rest["aria-label"] : tooltip;

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {asChild ? (
            <Button
              variant={variant}
              size={size}
              asChild
              {...rest}
              aria-label={ariaLabel}
              className={cn("size-6 p-1", className)}
              ref={ref}
            >
              {children}
            </Button>
          ) : (
            <Button
              variant={variant}
              size={size}
              {...rest}
              aria-label={ariaLabel}
              className={cn("size-6 p-1", className)}
              ref={ref}
            >
              {children}
            </Button>
          )}
        </TooltipTrigger>
        <TooltipContent side={side}>{tooltip}</TooltipContent>
      </Tooltip>
    );
  },
);

TooltipIconButton.displayName = "TooltipIconButton";
