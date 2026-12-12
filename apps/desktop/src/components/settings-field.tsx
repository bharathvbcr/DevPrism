import type { ReactNode } from "react";

import {
  FormField,
  type FormFieldControlProps,
} from "@/components/ui/form-field";
import { cn } from "@/lib/utils";

export type SettingsFieldControlProps = FormFieldControlProps;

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
 * Thin settings-layout wrapper around `FormField`.
 */
export function SettingsField({
  className,
  labelClassName,
  ...props
}: SettingsFieldProps) {
  return (
    <FormField
      className={cn("grid min-w-0 content-start gap-1.5", className)}
      labelClassName={cn(
        "font-medium text-muted-foreground text-xs leading-snug",
        labelClassName,
      )}
      {...props}
    />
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
