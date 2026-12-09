import * as React from "react";

import { cn } from "cn";
import { Loader2 } from "lucide-react";

import type { ButtonVariant, ControlSize } from "@/design-system/tokens";

export interface TerminalButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
  loading?: boolean;
  /** Icon rendered before label */
  leftIcon?: React.ReactNode;
  /** Icon rendered after label */
  rightIcon?: React.ReactNode;
}

const SIZE_CLASSES: Record<ControlSize, string> = {
  lg: "h-[var(--control-lg)] px-[var(--control-padding-lg)] text-[var(--font-control)] [&_svg]:size-[var(--icon-md)]",
  md: "h-[var(--control-md)] px-[var(--control-padding-md)] text-[var(--font-control)] [&_svg]:size-[var(--icon-md)]",
  sm: "h-[var(--control-sm)] px-[var(--control-padding-sm)] text-[var(--font-control-sm)] [&_svg]:size-[var(--icon-sm)]",
  xs: "h-[var(--control-xs)] px-[var(--control-padding-xs)] text-[var(--font-control-xs)] [&_svg]:size-[var(--icon-sm)]",
};

const ICON_SIZE_CLASSES: Record<ControlSize, string> = {
  lg: "size-[var(--control-lg)] [&_svg]:size-[var(--icon-md)]",
  md: "size-[var(--control-md)] [&_svg]:size-[var(--icon-md)]",
  sm: "size-[var(--control-sm)] [&_svg]:size-[var(--icon-sm)]",
  xs: "size-[var(--control-xs)] [&_svg]:size-[var(--icon-sm)]",
};

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "border-[var(--color-primary)] bg-[var(--color-primary)] text-[var(--text-on-primary)] hover:border-[var(--color-primary-hover)] hover:bg-[var(--color-primary-hover)] active:border-[var(--color-primary-pressed)] active:bg-[var(--color-primary-pressed)]",
  secondary:
    "border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-toolbar)]",
  ghost:
    "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-toolbar)]",
  destructive:
    "border-[var(--color-loss)] bg-transparent text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)] active:bg-[var(--bg-flash-down)]",
  "trading-buy":
    "border-[var(--bg-trading-buy)] bg-[var(--bg-trading-buy)] text-[var(--text-on-trading)] hover:border-[var(--bg-trading-buy-hover)] hover:bg-[var(--bg-trading-buy-hover)]",
  "trading-sell":
    "border-[var(--bg-trading-sell)] bg-[var(--bg-trading-sell)] text-[var(--text-on-trading)] hover:border-[var(--bg-trading-sell-hover)] hover:bg-[var(--bg-trading-sell-hover)]",
};

const BASE_CLASSES =
  "relative inline-flex shrink-0 items-center justify-center gap-[var(--control-gap)] whitespace-nowrap rounded-[var(--radius-control)] border font-medium select-none transition-[background-color,border-color,color,opacity] duration-[var(--motion-micro)] ease-[var(--ease-standard)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--focus-ring)] disabled:pointer-events-none disabled:border-[var(--border-subtle)] disabled:bg-[var(--bg-disabled)] disabled:text-[var(--text-disabled)]";

/**
 * Institutional Button (MD §5, §31.2):
 * - Heights: lg 36px, md 32px, sm 28px, xs 24px; radius 4px; border 1px; gap 6px.
 * - Loading preserves exact button width and blocks double-submit.
 * - Zero scale-on-hover, zero gradients, zero decorative glow.
 */
export const TerminalButton = React.forwardRef<HTMLButtonElement, TerminalButtonProps>(function TerminalButton(
  {
    variant = "secondary",
    size = "md",
    loading = false,
    disabled,
    leftIcon,
    rightIcon,
    children,
    className,
    type = "button",
    ...props
  },
  ref,
) {
  const isDisabled = Boolean(disabled || loading);
  return (
    <button
      ref={ref}
      type={type}
      data-no-press="true"
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={cn(BASE_CLASSES, SIZE_CLASSES[size], VARIANT_CLASSES[variant], className)}
      {...props}
    >
      {loading ? (
        <>
          <span className="inline-flex items-center gap-[var(--control-gap)] opacity-0" aria-hidden="true">
            {leftIcon}
            {children}
            {rightIcon}
          </span>
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Loader2 className="animate-spin" />
          </span>
        </>
      ) : (
        <>
          {leftIcon}
          {children}
          {rightIcon}
        </>
      )}
    </button>
  );
});

export interface IconButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  /** Required accessible name and default tooltip (MD §4, §25) */
  label: string;
  icon: React.ReactNode;
  variant?: Exclude<ButtonVariant, "trading-buy" | "trading-sell">;
  size?: ControlSize;
  loading?: boolean;
  active?: boolean;
}

/**
 * Square IconButton (36×36, 32×32, 28×28, 24×24) with required accessible label and tooltip.
 */
export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    label,
    icon,
    variant = "ghost",
    size = "sm",
    loading = false,
    active = false,
    disabled,
    className,
    title,
    type = "button",
    ...props
  },
  ref,
) {
  const isDisabled = Boolean(disabled || loading);
  return (
    <button
      ref={ref}
      type={type}
      data-no-press="true"
      aria-label={label}
      title={title ?? label}
      aria-pressed={active || undefined}
      aria-busy={loading || undefined}
      disabled={isDisabled}
      className={cn(
        BASE_CLASSES,
        ICON_SIZE_CLASSES[size],
        VARIANT_CLASSES[variant],
        active && "border-[var(--border-active)] bg-[var(--bg-selected)] text-[var(--text-active)]",
        className,
      )}
      {...props}
    >
      {loading ? <Loader2 className="animate-spin" /> : icon}
    </button>
  );
});
