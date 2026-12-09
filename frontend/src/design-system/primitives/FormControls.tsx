import * as React from "react";

import { cn } from "cn";
import { Check, Search, X } from "lucide-react";

export type FieldControlSize = "lg" | "md" | "sm" | "xs";

const INPUT_SIZE_CLASSES: Record<FieldControlSize, string> = {
  lg: "h-[var(--control-lg)] px-3 text-[var(--font-control)]",
  md: "h-[var(--control-md)] px-2.5 text-[var(--font-body)]",
  sm: "h-[var(--control-sm)] px-2.5 text-[var(--font-control-sm)]",
  xs: "h-[var(--control-xs)] px-1.5 text-[var(--font-control-xs)]",
};

const INPUT_BASE =
  "w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 transition-[border-color,background-color] duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--border-active)] focus-visible:border-[var(--focus-ring)] focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--focus-ring-soft)] disabled:cursor-not-allowed disabled:bg-[var(--bg-disabled)] disabled:text-[var(--text-disabled)]";

export interface TerminalInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: FieldControlSize;
  invalid?: boolean;
}

export const TerminalInput = React.forwardRef<HTMLInputElement, TerminalInputProps>(function TerminalInput(
  { size = "md", invalid = false, className, ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      aria-invalid={invalid || undefined}
      className={cn(
        INPUT_BASE,
        INPUT_SIZE_CLASSES[size],
        invalid && "border-[var(--color-loss)] focus-visible:border-[var(--color-loss)]",
        className,
      )}
      {...props}
    />
  );
});

export interface TerminalNumberInputProps extends Omit<TerminalInputProps, "type"> {
  suffix?: string;
}

export const TerminalNumberInput = React.forwardRef<HTMLInputElement, TerminalNumberInputProps>(
  function TerminalNumberInput({ suffix, className, ...props }, ref) {
    if (!suffix) {
      return (
        <TerminalInput
          ref={ref}
          type="number"
          className={cn("financial-number text-right", className)}
          {...props}
        />
      );
    }
    return (
      <div className="relative flex items-center">
        <TerminalInput
          ref={ref}
          type="number"
          className={cn("financial-number pr-10 text-right", className)}
          {...props}
        />
        <span className="pointer-events-none absolute right-2.5 text-[11px] font-medium text-[var(--text-secondary)]">
          {suffix}
        </span>
      </div>
    );
  },
);

export interface TerminalSearchInputProps extends Omit<TerminalInputProps, "type" | "value" | "onChange"> {
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
}

export const TerminalSearchInput = React.forwardRef<HTMLInputElement, TerminalSearchInputProps>(
  function TerminalSearchInput({ value, onChange, onClear, size = "sm", className, ...props }, ref) {
    return (
      <div className={cn("relative flex items-center", className)}>
        <Search className="pointer-events-none absolute left-2.5 size-[var(--icon-sm)] text-[var(--text-secondary)]" />
        <TerminalInput
          ref={ref}
          type="search"
          size={size}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={cn("pl-8", value && "pr-7")}
          {...props}
        />
        {value ? (
          <button
            type="button"
            data-no-press="true"
            aria-label="Очистить поиск"
            onClick={() => {
              onChange("");
              onClear?.();
            }}
            className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="size-3" />
          </button>
        ) : null}
      </div>
    );
  },
);

export interface TerminalCheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  label?: React.ReactNode;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
}

/**
 * 14×14 Checkbox matching MD §5 & §7.
 */
export function TerminalCheckbox({
  checked,
  indeterminate = false,
  onChange,
  label,
  disabled = false,
  id,
  className,
  "aria-label": ariaLabel,
}: TerminalCheckboxProps) {
  const autoId = React.useId();
  const controlId = id ?? autoId;
  return (
    <label
      htmlFor={controlId}
      className={cn(
        "inline-flex cursor-pointer items-center gap-2 select-none text-[var(--font-body)] text-[var(--text-primary)]",
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      <button
        id={controlId}
        type="button"
        role="checkbox"
        data-no-press="true"
        aria-checked={indeterminate ? "mixed" : checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        className={cn(
          "inline-flex size-[var(--checkbox-size)] shrink-0 items-center justify-center rounded-[3px] border transition-[background-color,border-color] duration-[var(--motion-micro)] ease-[var(--ease-standard)]",
          checked || indeterminate
            ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-[var(--text-on-primary)]"
            : "border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-active)]",
        )}
      >
        {indeterminate ? (
          <span className="h-[2px] w-2 rounded-full bg-current" />
        ) : checked ? (
          <Check className="size-3 stroke-[2.5]" />
        ) : null}
      </button>
      {label ? <span>{label}</span> : null}
    </label>
  );
}

export interface TerminalSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: React.ReactNode;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
}

/**
 * 30×16 Switch matching MD §5 & §31.2 (80ms thumb transition).
 */
export function TerminalSwitch({
  checked,
  onChange,
  label,
  disabled = false,
  id,
  className,
  "aria-label": ariaLabel,
}: TerminalSwitchProps) {
  const autoId = React.useId();
  const controlId = id ?? autoId;
  return (
    <label
      htmlFor={controlId}
      className={cn(
        "inline-flex cursor-pointer items-center gap-2 select-none text-[var(--font-body)] text-[var(--text-primary)]",
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      <button
        id={controlId}
        type="button"
        role="switch"
        data-no-press="true"
        aria-checked={checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        className={cn(
          "relative inline-flex h-[var(--switch-height)] w-[var(--switch-width)] shrink-0 items-center rounded-full border transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)]",
          checked
            ? "border-[var(--color-primary)] bg-[var(--color-primary)]"
            : "border-[var(--border-default)] bg-[var(--bg-control)]",
        )}
      >
        <span
          className={cn(
            "pointer-events-none block size-3 rounded-full bg-white transition-transform duration-[var(--motion-micro)] ease-[var(--ease-standard)]",
            checked ? "translate-x-[15px]" : "translate-x-[1px]",
          )}
        />
      </button>
      {label ? <span>{label}</span> : null}
    </label>
  );
}

export interface FormFieldProps {
  label: React.ReactNode;
  htmlFor?: string;
  required?: boolean;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function FormField({
  label,
  htmlFor,
  required = false,
  hint,
  error,
  children,
  className,
}: FormFieldProps) {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <label
        htmlFor={htmlFor}
        className="flex items-center gap-1 text-[12px] font-medium text-[var(--text-secondary)]"
      >
        <span>{label}</span>
        {required ? <span className="text-[var(--color-loss)]" aria-hidden="true">*</span> : null}
      </label>
      {children}
      {error ? (
        <p role="alert" className="text-[11px] font-medium text-[var(--color-loss)]">
          {error}
        </p>
      ) : hint ? (
        <p className="text-[11px] text-[var(--text-secondary)]">{hint}</p>
      ) : null}
    </div>
  );
}
