import { TanStackDevtools } from "@tanstack/react-devtools";
import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";

import { Toaster } from "@/components/ui/toast";
import { ExternalLinkHandler } from "@/components/desktop/ExternalLinkHandler";
import { DesktopSessionGate } from "@/components/desktop/DesktopSessionGate";
import { FrontendUpdateBanner } from "@/components/desktop/FrontendUpdateBanner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { APP_CONFIG } from "@/config/app-config";
import { fontRegistry } from "@/lib/fonts/registry";
import { LiveSocketProvider } from "@/framework/use-live-socket";
import { PREFERENCE_DEFAULTS } from "@/lib/preferences/preferences-config";
import { ThemeBootScript } from "@/scripts/theme-boot";
import { PreferencesStoreProvider } from "@/stores/preferences/preferences-provider";

import appCss from "../styles/styles.css?url";
import { NotFound } from "./-components/not-found";
import { RootError } from "./-components/root-error";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      {
        charSet: "utf-8",
      },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      {
        title: APP_CONFIG.meta.title,
      },
      {
        name: "description",
        content: APP_CONFIG.meta.description,
      },
      {
        name: "theme-color",
        content: "#000000",
      },
      {
        property: "og:type",
        content: "website",
      },
      {
        property: "og:title",
        content: APP_CONFIG.meta.title,
      },
      {
        property: "og:description",
        content: APP_CONFIG.meta.description,
      },
      {
        property: "og:image",
        content: "/og-image.png",
      },
      {
        property: "og:image:width",
        content: "1200",
      },
      {
        property: "og:image:height",
        content: "630",
      },
      {
        name: "twitter:card",
        content: "summary_large_image",
      },
      {
        name: "twitter:title",
        content: APP_CONFIG.meta.title,
      },
      {
        name: "twitter:description",
        content: APP_CONFIG.meta.description,
      },
      {
        name: "twitter:image",
        content: "/og-image.png",
      },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      {
        rel: "stylesheet",
        href: fontRegistry.inter.stylesheet,
      },
      {
        rel: "stylesheet",
        href: fontRegistry.ibmPlexMono.stylesheet,
      },
      {
        rel: "icon",
        href: "/favicon.svg",
        type: "image/svg+xml",
      },
      {
        rel: "icon",
        href: "/favicon.ico",
        sizes: "16x16 32x32 48x48",
      },
      {
        rel: "icon",
        href: "/favicon-16x16.png",
        sizes: "16x16",
        type: "image/png",
      },
      {
        rel: "icon",
        href: "/favicon-32x32.png",
        sizes: "32x32",
        type: "image/png",
      },
      {
        rel: "icon",
        href: "/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        rel: "icon",
        href: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
      {
        rel: "apple-touch-icon",
        href: "/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
      },
      {
        rel: "manifest",
        href: "/site.webmanifest",
      },
    ],
  }),
  errorComponent: RootError,
  notFoundComponent: NotFound,
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  const { theme_mode, theme_preset, content_layout, navbar_style, sidebar_variant, sidebar_collapsible, font } =
    PREFERENCE_DEFAULTS;

  const isLightweightSecondaryShell =
    typeof window !== "undefined" &&
    (window.location.pathname === "/pip" ||
      window.location.pathname.startsWith("/pip/") ||
      window.location.pathname === "/popover" ||
      window.location.pathname.startsWith("/popover/"));

  return (
    <html
      lang="ru"
      translate="no"
      data-theme={theme_mode === "light" ? "light" : "dark"}
      data-theme-mode={theme_mode}
      data-theme-preset={theme_preset}
      data-content-layout={content_layout}
      data-navbar-style={navbar_style}
      data-sidebar-variant={sidebar_variant}
      data-sidebar-collapsible={sidebar_collapsible}
      data-font={font}
      data-table-density={PREFERENCE_DEFAULTS.table_density}
      data-ui-scale={PREFERENCE_DEFAULTS.ui_scale}
      data-motion-pref={PREFERENCE_DEFAULTS.motion_mode}
      data-motion-mode={PREFERENCE_DEFAULTS.motion_mode}
      data-quote-flash={PREFERENCE_DEFAULTS.quote_flash}
      suppressHydrationWarning
    >
      <head>
        {/* Applies theme and layout preferences on load to avoid flicker and unnecessary server rerenders. */}
        <ThemeBootScript />
        <HeadContent />
      </head>
      <body className="h-full overflow-hidden antialiased">
        {isLightweightSecondaryShell ? (
          <PreferencesStoreProvider initialValues={PREFERENCE_DEFAULTS}>
            <DesktopSessionGate>{children}</DesktopSessionGate>
          </PreferencesStoreProvider>
        ) : (
          <TooltipProvider>
            <PreferencesStoreProvider initialValues={PREFERENCE_DEFAULTS}>
              <DesktopSessionGate>
                <LiveSocketProvider>
                  {children}
                  <Toaster />
                  <ExternalLinkHandler />
                  <FrontendUpdateBanner />
                </LiveSocketProvider>
              </DesktopSessionGate>
            </PreferencesStoreProvider>
          </TooltipProvider>
        )}
        {import.meta.env.DEV && !isLightweightSecondaryShell ? (
          <TanStackDevtools
            config={{
              position: "bottom-right",
            }}
            plugins={[
              {
                name: "Tanstack Router",
                render: <TanStackRouterDevtoolsPanel />,
              },
            ]}
          />
        ) : null}
        <Scripts />
      </body>
    </html>
  );
}
