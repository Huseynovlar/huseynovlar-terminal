import * as React from "react";

import { cn } from "cn";

export interface AssetIconProps {
  symbol: string;
  src?: string | null;
  category?: string;
  size?: "xs" | "sm" | "md";
  className?: string;
}

const SIZE_CLASSES: Record<"xs" | "sm" | "md", string> = {
  xs: "size-4 text-[8.5px]",
  sm: "size-5 text-[9.5px]",
  md: "size-6 text-[10.5px]",
};

function cleanMonogram(symbol: string): string {
  const clean = (symbol || "??")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/(USDT|USD|PERP)$/, "");
  if (clean.length >= 2) return clean.slice(0, 2);
  return (symbol || "??").toUpperCase().slice(0, 2);
}

/**
 * Institutional compact asset icon with crisp 2-letter monochrome fallback (Anti-AI Pro UI).
 */
export function AssetIcon({ symbol, src, size = "sm", className }: AssetIconProps) {
  const [imgFailed, setImgFailed] = React.useState(false);
  const monogram = cleanMonogram(symbol);

  if (src && !imgFailed) {
    return (
      <img
        src={src}
        alt={symbol}
        onError={() => setImgFailed(true)}
        className={cn(
          "shrink-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] object-cover",
          SIZE_CLASSES[size],
          className,
        )}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono font-semibold tracking-tight text-[var(--text-secondary)] select-none",
        SIZE_CLASSES[size],
        className,
      )}
    >
      {monogram}
    </span>
  );
}
