import * as React from "react";

import { cn } from "cn";

export interface AssetIconProps {
  symbol: string;
  src?: string | null;
  category?: string;
  size?: "xs" | "sm" | "md" | number;
  className?: string;
}

const FX_COUNTRY_MAP: Record<string, string> = {
  USD: "us",
  EUR: "eu",
  GBP: "gb",
  JPY: "jp",
  CHF: "ch",
  CAD: "ca",
  AUD: "au",
  NZD: "nz",
  TRY: "tr",
  AZN: "az",
  RUB: "ru",
  CNY: "cn",
  CNH: "cn",
  HKD: "hk",
  SGD: "sg",
  SEK: "se",
  NOK: "no",
  MXN: "mx",
  ZAR: "za",
  PLN: "pl",
};

/**
 * Monochrome black-ink brand marks that disappear on dark surfaces unless inverted to crisp white.
 * Colored brand logos (AVAX, BNB, AVGO, ADA, BTC, ETH, NVDA, MSFT, FX flags, etc.) are intentionally excluded.
 */
const DARK_INVERT_SYMBOLS = new Set([
  "AAPL",
  "AMD",
  "UBER",
  "SONY",
  "NKE",
  "JPM",
  "BLK",
  "X",
  "XRP",
  "XRPUSD",
  "XRPUSDT",
  "DOT",
  "DOTUSD",
  "DOTUSDT",
  "SOL",
  "SOLUSD",
  "SOLUSDT",
  "TON",
  "TONUSD",
  "TONUSDT",
  "ADA",
  "ADAUSD",
  "ADAUSDT",
  "LINK",
  "LINKUSD",
  "LINKUSDT",
  "UNI",
  "UNIUSD",
  "UNIUSDT",
  "ATOM",
  "NEAR",
  "APT",
  "SUI",
  "HBAR",
  "ALGO",
  "XLM",
  "PLTR",
  "SQ",
  "XYZ",
  "MS",
  "NDAQ",
  "SPGI",
  "MCO",
  "BRK",
  "BRKB",
  "BRKA",
  "ADDYY",
  "LVMUY",
  "NYT",
  "ARM",
  "ASML",
  "KLAC",
  "LRCX",
  "AMAT",
  "SNPS",
  "CDNS",
  "DELL",
  "HPQ",
  "HPE",
  "LMT",
  "NOC",
  "GD",
  "AXON",
  "FAST",
  "GWW",
  "UNP",
  "NSC",
  "CSX",
]);

/**
 * Mixed dark-text + colored-accent logos that previously used white square chips;
 * AMZN is rendered as a native transparent dark-safe SVG vector (white wordmark + #FF9900 smile).
 */
const DARK_LIGHT_CHIP_SYMBOLS = new Set<string>([]);

function resolvePixelSize(size: "xs" | "sm" | "md" | number): number {
  if (typeof size === "number") return Math.max(14, size);
  if (size === "xs") return 18;
  if (size === "md") return 26;
  return 22;
}

function cleanSymbol(raw: string): string {
  return (raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/(C|M|RAW|PRO)$/, "");
}

function baseTickerForFilter(norm: string): string {
  if (norm.endsWith("USDT") && norm.length > 4) return norm.slice(0, -4);
  if (norm.endsWith("USD") && norm.length > 3 && !FX_COUNTRY_MAP[norm.slice(0, 3)]) {
    return norm.slice(0, -3);
  }
  return norm;
}

function cleanMonogram(symbol: string): string {
  const clean = (symbol || "??")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/(USDT|USD|PERP)$/, "");
  if (clean.length >= 2) return clean.slice(0, 2);
  return (symbol || "??").toUpperCase().slice(0, 2);
}

/**
 * Unified institutional AssetIcon (Anti-AI Pro UI + Dark Mode Inversion):
 * 1. Dual FX flags via bundled flags.css for 6-char FX pairs (EURUSD, GBPUSD, USDJPY, etc.).
 * 2. Official logo proxy (`/api/v1/assets/logo/{symbol}`) with `object-contain`, centered,
 *    clean 3px inner padding inside a `4px`-radius bordered container (zero cropping).
 * 3. Automatic Dark Mode inversion for monochrome black logos (AAPL, AMD, UBER, SONY, NKE, JPM, BLK, X, XRP)
 *    and subtle light chip for mixed dark+color logos (AMZN).
 * 4. Crisp 2-letter monochrome fallback on error.
 */
export function AssetIcon({ symbol, src, size = "sm", className }: AssetIconProps) {
  const [imgFailed, setImgFailed] = React.useState(false);
  const px = resolvePixelSize(size);
  const norm = cleanSymbol(symbol || "");
  const baseSym = baseTickerForFilter(norm);

  React.useEffect(() => {
    setImgFailed(false);
  }, [symbol, src]);

  // 1. FX dual country flags
  if (norm.length === 6) {
    const base = norm.slice(0, 3);
    const quote = norm.slice(3, 6);
    const baseCc = FX_COUNTRY_MAP[base];
    const quoteCc = FX_COUNTRY_MAP[quote];
    if (baseCc && quoteCc) {
      const flagSize = Math.max(10, Math.round(px * 0.62));
      return (
        <span
          className={cn(
            "relative inline-flex shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]",
            className,
          )}
          style={{ width: px, height: px }}
          title={norm}
        >
          <span
            className={`fi fi-${baseCc} fis rounded-[2px]`}
            style={{
              width: flagSize,
              height: flagSize,
              position: "absolute",
              left: 1,
              top: 1,
            }}
          />
          <span
            className={`fi fi-${quoteCc} fis rounded-[2px]`}
            style={{
              width: flagSize,
              height: flagSize,
              position: "absolute",
              right: 1,
              bottom: 1,
            }}
          />
        </span>
      );
    }
  }

  // 1b. Native transparent dark-safe SVG for AMZN (removes opaque white square in Dark Mode)
  if (norm === "AMZN" || baseSym === "AMZN") {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]",
          className,
        )}
        style={{ width: px, height: px, padding: px >= 24 ? 3 : 2 }}
        title="AMZN"
      >
        <svg viewBox="0 0 32 32" className="h-full w-full" aria-hidden="true">
          <text
            x="16"
            y="18.5"
            textAnchor="middle"
            fill="currentColor"
            fontFamily="IBM Plex Sans, sans-serif"
            fontWeight="700"
            fontSize="16"
          >
            a
          </text>
          <path
            d="M6.5 22.8C11.8 26.2 19.6 26.4 25.2 22.6"
            fill="none"
            stroke="#FF9900"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
          <path
            d="M23.2 21.4L26.2 22.1L24.8 24.9"
            fill="none"
            stroke="#FF9900"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  // 2. Same-origin backend logo proxy (always resolved even if src prop is omitted)
  const resolvedSrc =
    src && (src.startsWith("/api/v1/assets/logo/") || src.startsWith("http") || src.startsWith("data:"))
      ? src
      : norm.length > 0
        ? `/api/v1/assets/logo/${encodeURIComponent(norm)}`
        : null;

  const shouldInvert = DARK_INVERT_SYMBOLS.has(norm) || DARK_INVERT_SYMBOLS.has(baseSym);
  const needsLightChip = !shouldInvert && (DARK_LIGHT_CHIP_SYMBOLS.has(norm) || DARK_LIGHT_CHIP_SYMBOLS.has(baseSym));

  if (resolvedSrc && !imgFailed) {
    const pad = px >= 24 ? 3 : 2;
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]",
          needsLightChip && "ht-asset-logo-light-chip",
          className,
        )}
        style={{ width: px, height: px, padding: pad }}
        title={norm || symbol}
      >
        <img
          src={resolvedSrc}
          alt={norm || symbol}
          loading="lazy"
          onError={() => setImgFailed(true)}
          className={cn("h-full w-full object-contain", shouldInvert && "ht-asset-logo-invert")}
        />
      </span>
    );
  }

  // 3. Crisp 2-letter monochrome fallback
  const monogram = cleanMonogram(symbol);
  return (
    <span
      aria-hidden="true"
      style={{
        width: px,
        height: px,
        fontSize: Math.max(8, Math.round(px * 0.42)),
      }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono font-semibold tracking-tight text-[var(--text-secondary)] select-none",
        className,
      )}
      title={norm || symbol}
    >
      {monogram}
    </span>
  );
}
