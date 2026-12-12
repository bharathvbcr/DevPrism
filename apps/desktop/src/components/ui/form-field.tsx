import * as React from "react";

import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

interface FormFieldContextValue {
  id: string;
  labelId?: string;
}

const FormFieldContext = React.createContext<FormFieldContextValue | null>(
  null,
);

function useFormFieldContext() {
  return React.useContext(FormFieldContext);
}

interface FormFieldProps extends Omit<React.ComponentProps<"div">, "id"> {
  /** Visible label text or element associated with the control via htmlFor and aria-labelledby. */
  label?: React.ReactNode;
  /** Optional explicit control id; overrides the generated React useId() value. */
  id?: string;
  /** Optional className applied to the rendered Label element. */
  labelClassName?: string;
  /** Optional wrapper element tag (defaults to "div"). */
  as?: "div" | "section";
}

function FormField({
  label,
  id,
  labelClassName,
  as = "div",
  className,
  children,
  ...props
}: FormFieldProps) {
  const generatedId = React.useId();
  const controlId = id ?? generatedId;
  const labelId = label ? `${controlId}-label` : undefined;

  const contextValue = React.useMemo(
    () => ({ id: controlId, labelId }),
    [controlId, labelId],
  );

  const Comp = as;

  return (
    <FormFieldContext.Provider value={contextValue}>
      <Comp
        data-slot="form-field"
        className={cn("space-y-1.5", className)}
        {...props}
      >
        {label ? (
          <Label id={labelId} htmlFor={controlId} className={labelClassName}>
            {label}
          </Label>
        ) : null}
        {children}
      </Comp>
    </FormFieldContext.Provider>
  );
}

export { FormField, useFormFieldContext, type FormFieldProps };
