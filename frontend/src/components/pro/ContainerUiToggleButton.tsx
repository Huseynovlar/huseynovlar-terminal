import { useEffect, useState } from "react";

import { Monitor } from "lucide-react";

import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";

interface UiStatusResponse {
  supported: boolean;
  ui_enabled: boolean;
  services: Record<string, string>;
  node_id?: string;
  container?: string;
  exec_denied?: boolean;
  error_msg?: string;
}

const uiStatusCache = new Map<string, { ts: number; data: UiStatusResponse }>();
const CACHE_TTL_MS = 20_000;
const STORAGE_PREFIX = "ht_ui_toggle_v1:";

function readCachedStatus(cacheKey: string): { ts: number; data: UiStatusResponse } | null {
  const mem = uiStatusCache.get(cacheKey);
  if (mem) return mem;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${cacheKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ts?: number; data?: UiStatusResponse };
    if (parsed && typeof parsed.ts === "number" && parsed.data) {
      const entry = { ts: parsed.ts, data: parsed.data };
      uiStatusCache.set(cacheKey, entry);
      return entry;
    }
  } catch {
    // Ignore storage errors in restricted webviews / Tauri
  }
  return null;
}

function writeCachedStatus(cacheKey: string, data: UiStatusResponse): void {
  const entry = { ts: Date.now(), data };
  uiStatusCache.set(cacheKey, entry);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${STORAGE_PREFIX}${cacheKey}`, JSON.stringify(entry));
  } catch {
    // Ignore storage quota/access errors
  }
}

const INFRA_SKIP_PATTERNS = [
  "postgres",
  "redis",
  "caddy",
  "nginx",
  "docker-proxy",
  "socket-proxy",
  "freellmapi",
  "terminal-backend",
  "terminal-frontend",
  "terminal-worker",
  "huseynovlar-core",
  "huseynovlar-web",
  "huseynovlar-worker",
];

function shouldProbeContainer(name: string, forceProbe?: boolean): boolean {
  if (forceProbe) return true;
  const low = (name || "").trim().toLowerCase();
  if (!low) return false;
  return !INFRA_SKIP_PATTERNS.some((p) => low.includes(p));
}

export function ContainerUiToggleButton({
  nodeId,
  containerName,
  isRunning,
  forceProbe = false,
}: {
  nodeId?: string;
  containerName: string;
  isRunning: boolean;
  forceProbe?: boolean;
}) {
  const effNode = (nodeId || "main").trim() || "main";
  const cacheKey = `${effNode}:${containerName}`;
  const [status, setStatus] = useState<UiStatusResponse | null>(() => {
    const cached = readCachedStatus(cacheKey);
    return cached ? cached.data : null;
  });
  const [toggling, setToggling] = useState(false);

  useEffect(() => {
    if (!isRunning || !containerName || !shouldProbeContainer(containerName, forceProbe)) {
      return;
    }
    const cached = readCachedStatus(cacheKey);
    if (cached) {
      setStatus(cached.data);
      if (Date.now() - cached.ts < CACHE_TTL_MS) {
        return;
      }
    }
    let active = true;
    const controller = new AbortController();
    apiRequest<UiStatusResponse>(
      `/ops/containers/${encodeURIComponent(effNode)}/${encodeURIComponent(containerName)}/ui-status`,
      { signal: controller.signal },
    )
      .then((res) => {
        if (!active) return;
        writeCachedStatus(cacheKey, res);
        setStatus(res);
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        const low = msg.toLowerCase();
        if (low.includes("does not allow exec") || low.includes("exec=0") || msg.includes("403")) {
          const denied: UiStatusResponse = {
            supported: false,
            ui_enabled: false,
            services: {},
            exec_denied: true,
            error_msg: msg,
          };
          writeCachedStatus(cacheKey, denied);
          setStatus(denied);
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [cacheKey, containerName, effNode, forceProbe, isRunning]);

  if (!isRunning) return null;

  if (status?.exec_denied) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          notify.error(
            "Docker proxy не разрешает exec",
            `Нода «${effNode}»: включите EXEC=1 и POST=1 в docker-socket-proxy для управления GUI (${containerName})`,
          );
        }}
        title={`Docker proxy на ноде «${effNode}» запрещает exec (EXEC=0). Включите EXEC=1 и POST=1 для переключения UI: ON / OFF.`}
        className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--color-warning)]/50 bg-[var(--bg-toolbar)] px-2 font-mono text-[10px] font-semibold text-[var(--color-warning)] hover:border-[var(--color-warning)]"
      >
        <Monitor className="size-3 shrink-0" />
        <span>UI: EXEC=0</span>
      </button>
    );
  }

  if (!status?.supported) return null;

  const serviceEntries = Object.entries(status.services || {});
  const runningServices = serviceEntries.filter(([, st]) => st === "RUNNING" || st === "STARTING");
  const isOn = runningServices.length > 0 || Boolean(status.ui_enabled);

  const handleToggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (toggling) return;
    setToggling(true);
    const nextEnabled = !isOn;
    const statusUrl = `/ops/containers/${encodeURIComponent(effNode)}/${encodeURIComponent(containerName)}/ui-status`;
    try {
      const res = await apiRequest<UiStatusResponse>(
        `/ops/containers/${encodeURIComponent(effNode)}/${encodeURIComponent(containerName)}/ui-toggle`,
        {
          method: "POST",
          body: JSON.stringify({ enabled: nextEnabled }),
        },
      );
      writeCachedStatus(cacheKey, res);
      setStatus(res);
      const svcNames = Object.keys(res.services || {});
      const svcSummary = svcNames.length > 0 ? svcNames.join(" / ") : "xfce / x11vnc / xrdp";
      if (res.ui_enabled) {
        notify.success("GUI включён", `${containerName} · ${svcSummary} запущены`);
      } else {
        notify.success("GUI отключён — MT5 продолжает работу в фоне", `${containerName} · ${svcSummary} остановлены`);
      }
    } catch (err) {
      notify.error("Ошибка управления GUI", err instanceof Error ? err.message : String(err));
      // Re-probe factual Supervisor state so UI never drifts from actual container services
      try {
        const fresh = await apiRequest<UiStatusResponse>(statusUrl);
        writeCachedStatus(cacheKey, fresh);
        setStatus(fresh);
      } catch {
        // keep last known status
      }
    } finally {
      setToggling(false);
    }
  };

  const svcTooltip = serviceEntries.map(([k, v]) => `${k}: ${v}`).join(" · ");

  return (
    <button
      type="button"
      disabled={toggling}
      onClick={(e) => void handleToggle(e)}
      title={svcTooltip ? `GUI (${svcTooltip})` : isOn ? "Отключить GUI (MT5 останется работать)" : "Включить GUI"}
      className={`ht-pressable inline-flex h-6 items-center gap-1 rounded-[3px] border px-2 font-mono text-[10px] font-semibold tabular-nums transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] disabled:opacity-50 ${
        isOn
          ? "border-[var(--color-profit)]/60 bg-[var(--bg-flash-up)] text-[var(--color-profit)] hover:border-[var(--color-profit)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
      }`}
    >
      <Monitor className="size-3 shrink-0" />
      <span className={`size-1.5 rounded-full ${isOn ? "bg-[var(--color-profit)]" : "bg-[var(--text-secondary)]"}`} />
      <span>{toggling ? "UI: …" : isOn ? "UI: ON" : "UI: OFF"}</span>
    </button>
  );
}
