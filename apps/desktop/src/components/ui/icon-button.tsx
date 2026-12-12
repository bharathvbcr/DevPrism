import * as React from "react";

import { Button } from "@/components/ui/button";

type NonEmptyLabel<T extends string> = T extends "" ? never : T;

type IconButtonProps<T extends string = string> = Omit<
  React.ComponentProps<typeof Button>,
  "aria-label"
> & {
  /** Required accessible name for the icon-only button, applied as aria-label. */
  label: NonEmptyLabel<T>;
};

function IconButton<T extends string = string>({
  label,
  type = "button",
  variant = "ghost",
  size = "icon",
  children,
  ...props
}: IconButtonProps<T>) {
  const hiddenChildren = React.Children.map(children, (child) => {
    if (!React.isValidElement<Record<string, unknown>>(child)) {
      return child;
    }
    if ("aria-hidden" in child.props) {
      return child;
    }
    return React.cloneElement(child, { "aria-hidden": true });
  });

  return (
    <Button
      type={type}
      variant={variant}
      size={size}
      aria-label={label}
      {...props}
    >
      {hiddenChildren}
    </Button>
  );
}

export { IconButton, type IconButtonProps };
