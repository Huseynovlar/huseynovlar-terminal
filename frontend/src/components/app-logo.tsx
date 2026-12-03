import type { SVGProps } from "react";

/**
 * Official Huseynovlar Terminal Adaptive Brand Mark (huseynovlar-mark-adaptive.svg).
 * Strictly background-free: adapts automatically via `currentColor` (white on dark, dark ink on light)
 * paired with the signature `#1D4ED8` accent block.
 */
export function AppLogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 320 304"
      width={24}
      height={24}
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <rect x="0" y="0" width="68" height="304" fill="currentColor" />
      <rect x="156" y="0" width="68" height="304" fill="currentColor" />
      <rect x="68" y="120" width="88" height="64" fill="currentColor" />
      <rect x="256" y="240" width="64" height="64" fill="#1D4ED8" />
    </svg>
  );
}
