import * as React from "react";
import type { VariantProps } from "class-variance-authority";

import { Button, type buttonVariants } from "@/components/ui/button";

export interface IconButtonProps
  extends Omit<React.ComponentProps<"button">, "aria-label">,
    VariantProps<typeof buttonVariants> {
  /** Required accessible name for assistive technologies (bound to aria-label). */
  label: string;
  asChild?: boolean;
}

function IconButton({
  label,
  type = "button",
  variant = "ghost",
  size = "icon-sm",
  title,
  ...props
}: IconButtonProps) {
  return (
    <Button
      data-slot="icon-button"
      type={type}
      variant={variant}
      size={size}
      aria-label={label}
      title={title ?? label}
      {...props}
    />
  );
}

export { IconButton };
