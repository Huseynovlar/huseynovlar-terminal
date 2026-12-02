import { AssetIcon } from "@/components/core/AssetIcon";

export interface AssetLogoProps {
  symbol: string;
  size?: number;
  logoUrl?: string | null;
  className?: string;
}

/**
 * Same-origin CSP-safe AssetLogo — delegates to unified `<AssetIcon />`
 * so logo resolution, `object-contain` padding, FX dual flags, and Dark Mode
 * inversion are 100% consistent everywhere in Huseynovlar Terminal.
 */
export function AssetLogo({ symbol, size = 24, logoUrl, className = "" }: AssetLogoProps) {
  return <AssetIcon symbol={symbol} src={logoUrl} size={size} className={className} />;
}
