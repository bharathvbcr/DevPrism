import { type ReactNode, useId } from "react";

import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface FormFieldControlProps {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}

export interface FormFieldProps {
  label: ReactNode;
  id?: string;
  description?: ReactNode;
  helperText?: ReactNode;
  error?: ReactNode;
  /** Visually hide the label while keeping it accessible to screen readers. */
  hideLabel?: boolean;
  className?: string;
  labelClassName?: string;
  descriptionClassName?: string;
  helperTextClassName?: string;
  errorClassName?: string;
  children: (fieldProps: FormFieldControlProps) => ReactNode;
}

/**
 * Reusable accessible form field primitive that generates a stable ID via
 * `useId()`, binds `Label` via `htmlFor` (WCAG H44), and wires optional
 * description, helper text, and error slots through `aria-describedby` and
 * `aria-invalid`. Supports both visible labels and `sr-only` labels.
 */
export function FormField({
  label,
  id,
  description,
  helperText,
  error,
  hideLabel = false,
  className,
  labelClassName,
  descriptionClassName,
  helperTextClassName,
  errorClassName,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const descriptionId = description ? `${controlId}-description` : undefined;
  const helperId = helperText ? `${controlId}-helper` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy =
    [descriptionId, helperId, errorId].filter(Boolean).join(" ") || undefined;

  return (
    <div className={cn("grid min-w-0 content-start gap-1.5", className)}>
      <Label
        htmlFor={controlId}
        className={cn(hideLabel && "sr-only", labelClassName)}
      >
        {label}
      </Label>
      {description && (
        <p
          id={descriptionId}
          className={cn(
            "text-muted-foreground text-xs leading-relaxed",
            descriptionClassName,
          )}
        >
          {description}
        </p>
      )}
      {children({
        id: controlId,
        "aria-describedby": describedBy,
        "aria-invalid": error ? true : undefined,
      })}
      {helperText && (
        <p
          id={helperId}
          className={cn(
            "text-[11px] text-muted-foreground leading-snug",
            helperTextClassName,
          )}
        >
          {helperText}
        </p>
      )}
      {error && (
        <p
          id={errorId}
          role="alert"
          className={cn(
            "text-[11px] text-destructive leading-snug",
            errorClassName,
          )}
        >
          {error}
        </p>
      )}
    </div>
  );
}
