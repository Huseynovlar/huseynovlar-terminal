export type RouteSkeletonKind =
  | "dashboard"
  | "asset-terminal"
  | "multichart"
  | "map"
  | "treemap"
  | "fixed-table"
  | "form"
  | "analytics";

/**
 * Resolves the exact destination skeleton geometry from the target pathname.
 * Guarantees Asset Terminal & MultiChart NEVER flash a generic TableSkeleton (NAV-04 / SKEL-01).
 */
export function resolveRouteSkeletonKind(pathname: string): RouteSkeletonKind {
  const p = (pathname || "/").split("?")[0].replace(/\/+$/, "") || "/";

  if (p === "/dashboard" || p === "/dashboard/home" || p === "/") {
    return "dashboard";
  }

  if (
    p.startsWith("/markets/") ||
    p.startsWith("/asset/") ||
    p.startsWith("/assets/") ||
    p.startsWith("/portfolio/") ||
    p.startsWith("/dashboard/tickers/") ||
    (p.startsWith("/dashboard/hubs/") && !p.endsWith("/new") && !p.endsWith("/edit"))
  ) {
    return "asset-terminal";
  }

  if (p === "/multichart" || p.startsWith("/dashboard/multichart")) {
    return "multichart";
  }

  if (p === "/bmap" || p.startsWith("/dashboard/global-map")) {
    return "map";
  }

  if (p === "/heatmap" || p.startsWith("/dashboard/treemap")) {
    return "treemap";
  }

  if (
    p.startsWith("/settings") ||
    p.endsWith("/new") ||
    p.endsWith("/edit") ||
    p.startsWith("/dashboard/profile") ||
    p.startsWith("/dashboard/security") ||
    p.startsWith("/dashboard/preferences")
  ) {
    return "form";
  }

  if (
    p === "/markets" ||
    p === "/accounts" ||
    p === "/robots" ||
    p === "/journal" ||
    p === "/treasury" ||
    p === "/alerts" ||
    p === "/news" ||
    p === "/calendars" ||
    p === "/dividends" ||
    p === "/console" ||
    p === "/portfolio" ||
    p.startsWith("/dashboard/tickers") ||
    p.startsWith("/dashboard/accounts") ||
    p.startsWith("/dashboard/robots") ||
    p.startsWith("/dashboard/containers") ||
    p.startsWith("/dashboard/journal") ||
    p.startsWith("/dashboard/treasury") ||
    p.startsWith("/dashboard/news") ||
    p.startsWith("/dashboard/calendar") ||
    p.startsWith("/dashboard/hubs")
  ) {
    return "fixed-table";
  }

  return "analytics";
}
