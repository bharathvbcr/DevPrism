import { type ReactNode, useId } from "react";

import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface SettingsFieldControlProps {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}

export interface SettingsFieldProps {
  label: ReactNode;
  id?: string;
  description?: ReactNode;
  helperText?: ReactNode;
  error?: ReactNode;
  className?: string;
  labelClassName?: string;
  children: (fieldProps: SettingsFieldControlProps) => ReactNode;
}

/**
 * Reusable accessible Settings form field that enforces top-aligned label,
 * optional description, control, helper text, and validation error slots.
 * Generates stable IDs with `useId()` to bind `Label`, `Input`, and `Select`
 * via `htmlFor`, `aria-describedby`, and `aria-invalid`.
 */
export function SettingsField({
  label,
  id,
  description,
  helperText,
  error,
  className,
  labelClassName,
  children,
}: SettingsFieldProps) {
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
        className={cn(
          "font-medium text-muted-foreground text-xs leading-snug",
          labelClassName,
        )}
      >
        {label}
      </Label>
      {description && (
        <p
          id={descriptionId}
          className="text-muted-foreground text-xs leading-relaxed"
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
          className="text-[11px] text-muted-foreground leading-snug"
        >
          {helperText}
        </p>
      )}
      {error &&
        (typeof error === "string" ? (
          <p
            id={errorId}
            role="alert"
            className="text-[11px] text-destructive-text leading-snug"
          >
            {error}
          </p>
        ) : (
          <div id={errorId} role="alert">
            {error}
          </div>
        ))}
    </div>
  );
}

const COLUMN_CLASSES: Record<1 | 2 | 4, string> = {
  1: "grid-cols-1",
  2: "grid-cols-1 md:grid-cols-2",
  4: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
};

export interface SettingsFieldGroupProps {
  columns?: 1 | 2 | 4;
  description?: ReactNode;
  className?: string;
  gridClassName?: string;
  children: ReactNode;
}

/**
 * Top-aligned CSS grid container (`items-start`) for grouping `SettingsField`
 * primitives so controls share an identical top baseline regardless of
 * per-field helper text or validation errors.
 */
export function SettingsFieldGroup({
  columns = 1,
  description,
  className,
  gridClassName,
  children,
}: SettingsFieldGroupProps) {
  return (
    <div className={cn("space-y-3", className)}>
      <div
        className={cn(
          "grid items-start gap-4",
          COLUMN_CLASSES[columns],
          gridClassName,
        )}
      >
        {children}
      </div>
      {description && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {description}
        </p>
      )}
    </div>
  );
}
