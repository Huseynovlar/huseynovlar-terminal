import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, type Plugin } from "vite";

function resolveBuildId(): { build_id: string; built_at: string; version: string } {
  let gitSha = "local";
  try {
    gitSha = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    // ignore outside git
  }
  let version = "2.1.2";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as { version?: string };
    if (pkg.version) version = pkg.version;
  } catch {
    // ignore
  }
  const ts = Date.now();
  return {
    build_id: `${gitSha}-${ts}`,
    built_at: new Date(ts).toISOString(),
    version,
  };
}

const BUILD_META = resolveBuildId();

function emitVersionManifestPlugin(): Plugin {
  const payload = JSON.stringify(BUILD_META, null, 2);
  const writeTarget = (dir: string) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "version.json"), payload, "utf8");
    } catch {
      // ignore read-only targets
    }
  };
  return {
    name: "ht-version-manifest",
    buildStart() {
      writeTarget(path.resolve(__dirname, "public"));
    },
    closeBundle() {
      writeTarget(path.resolve(__dirname, "public"));
      writeTarget(path.resolve(__dirname, ".output/public"));
    },
  };
}

const config = defineConfig(({ mode }) => ({
  define: {
    __APP_BUILD_ID__: JSON.stringify(BUILD_META.build_id),
    __APP_BUILT_AT__: JSON.stringify(BUILD_META.built_at),
  },
  resolve: { tsconfigPaths: true },
  worker: { format: "es" },
  // MapLibre v6 must be bundled by Vite for TanStack Start SSR.
  ssr: { noExternal: ["maplibre-gl"] },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("/echarts/") || id.includes("/zrender/")) return "vendor-echarts";
          if (id.includes("/klinecharts/") || id.includes("/lightweight-charts/")) return "vendor-klinecharts";
          if (id.includes("/recharts/") || id.includes("/victory-vendor/")) return "vendor-recharts";
          if (
            id.includes("/maplibre-gl/") ||
            id.includes("/d3-geo/") ||
            id.includes("/topojson-client/") ||
            id.includes("/satellite.js/")
          ) {
            return "vendor-maps";
          }
          if (id.includes("/@fullcalendar/")) return "vendor-calendar";
          if (id.includes("/lucide-react/")) return "vendor-icons";
          if (
            id.includes("/react/") ||
            id.includes("/react-dom/") ||
            id.includes("/scheduler/") ||
            id.includes("/zustand/")
          ) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
  plugins: [
    emitVersionManifestPlugin(),
    ...(mode === "development"
      ? [
          devtools({
            injectSource: {
              enabled: true,
              ignore: {
                components: ["FullCalendar"],
              },
            },
          }),
        ]
      : []),
    tailwindcss(),
    tanstackStart(),
    nitro(),
    viteReact(),
  ],
}));

export default config;
