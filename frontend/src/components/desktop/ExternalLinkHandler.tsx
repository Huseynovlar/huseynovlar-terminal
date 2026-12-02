import { useEffect } from "react";

import { isTauriDesktop, openExternalWindow, openNewTerminalWindow } from "@/services/tauriBridge";

/**
 * Global desktop link & window.open interceptor (Post-Fix 3 §4):
 * - External http(s) links -> system browser via native opener (or open_external_window fallback)
 * - Internal terminal routes with target="_blank" or Cmd/Ctrl+Click -> new native terminal window
 */
export function ExternalLinkHandler() {
  useEffect(() => {
    if (!isTauriDesktop()) return;

    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.altKey) {
        return;
      }

      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.hasAttribute("download")) return;

      const rawHref = anchor.href;
      if (!rawHref) return;

      let destination: URL;
      try {
        destination = new URL(rawHref, window.location.href);
      } catch {
        return;
      }

      if (destination.protocol !== "https:" && destination.protocol !== "http:") return;

      const isExternal = destination.origin !== window.location.origin;
      const wantsNewWindow = anchor.target === "_blank" || event.metaKey || event.ctrlKey;

      if (isExternal) {
        event.preventDefault();
        event.stopPropagation();
        void openExternalWindow(destination.href);
        return;
      }

      if (wantsNewWindow) {
        event.preventDefault();
        event.stopPropagation();
        const routePath = `${destination.pathname}${destination.search}${destination.hash}`;
        void openNewTerminalWindow(routePath);
      }
    };

    document.addEventListener("click", handleClick, true);

    const originalOpen = window.open.bind(window);
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      if (url == null) return originalOpen(url, target, features);
      let destination: URL;
      try {
        destination = new URL(String(url), window.location.href);
      } catch {
        return originalOpen(url, target, features);
      }

      if (destination.protocol === "https:" || destination.protocol === "http:") {
        if (destination.origin !== window.location.origin) {
          void openExternalWindow(destination.href);
          return null;
        }
        if (!target || target === "_blank") {
          const routePath = `${destination.pathname}${destination.search}${destination.hash}`;
          void openNewTerminalWindow(routePath);
          return null;
        }
      }
      return originalOpen(url, target, features);
    }) as typeof window.open;

    return () => {
      document.removeEventListener("click", handleClick, true);
      window.open = originalOpen;
    };
  }, []);

  return null;
}
