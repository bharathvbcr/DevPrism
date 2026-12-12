import { cloneElement, isValidElement, type ReactNode, useId } from "react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface FormFieldProps {
  /** Visible label text rendered in `<Label htmlFor={id}>`. When omitted, no label is rendered. */
  label?: ReactNode;
  /** Optional explicit control id. Defaults to the child control's id or a React `useId()` value. */
  htmlFor?: string;
  /** Optional helper text rendered below the control. */
  description?: ReactNode;
  /** Optional className applied to the outer container. */
  className?: string;
  /** Optional className applied to the `<Label>`. */
  labelClassName?: string;
  /** Either a single form control element (receives `id` via `cloneElement` if unset) or a render function `(id: string) => ReactNode`. */
  children: ReactNode | ((id: string) => ReactNode);
}

/**
 * Shared accessible form field primitive that binds `<Label htmlFor={id}>`
 * to its associated control `id` via React `useId()`.
 */
export function FormField({
  label,
  htmlFor,
  description,
  className,
  labelClassName,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const childElement = isValidElement<{ id?: string }>(children)
    ? children
    : null;
  const id = htmlFor ?? childElement?.props.id ?? generatedId;

  const content =
    typeof children === "function"
      ? children(id)
      : !htmlFor && childElement
        ? cloneElement(childElement, { id: childElement.props.id ?? id })
        : children;

  return (
    <div className={cn("space-y-1.5", className)}>
      {label ? (
        <Label htmlFor={id} className={labelClassName}>
          {label}
        </Label>
      ) : null}
      {content}
      {description ? (
        <p className="text-[11px] text-muted-foreground">{description}</p>
      ) : null}
    </div>
  );
}
