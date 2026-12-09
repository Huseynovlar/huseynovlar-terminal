const CLIENT_VERSION = "2.1.7";

export type ErrorLogCategory = "UI Crash" | "API" | "WebSocket" | "Tauri Rust";

export interface ErrorLogEntry {
  id: string;
  timestamp_utc: string;
  category: ErrorLogCategory;
  message: string;
  route: string;
  stack?: string;
  context?: string;
  breadcrumbs: string[];
}

const STORAGE_KEY = "ht_error_log_v1";
const MAX_ENTRIES = 200;
const MAX_BREADCRUMBS = 5;
const DEFAULT_DEDUPE_WINDOW_MS = 5_000;

const breadcrumbs: string[] = [];
const listeners = new Set<() => void>();
let handlersInstalled = false;
let mirroringToTauri = false;

/**
 * Redacts Authorization, Bearer, api_key, token, password, and htk_/htd_/htro_ tokens
 * so secrets can never leak when copying or exporting diagnostic logs.
 */
export function sanitizeDiagnosticText(input: string): string {
  if (!input) return "";
  return input
    .replace(/\b(htk|htd|htro)_[A-Za-z0-9._-]+/g, "[REDACTED_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /((?:[?&]|\b)(?:access_token|refresh_token|api[_-]?key|token|password|passwd|secret|authorization|cookie)\s*[=:]\s*["']?)[^&#\s"',)}\]]+/gi,
      "$1[REDACTED]",
    )
    .replace(/((?:authorization|cookie)\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]");
}

function readEntries(): ErrorLogEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ErrorLogEntry[]) : [];
  } catch {
    return [];
  }
}

function writeEntries(entries: ErrorLogEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch {
    // ignore quota errors
  }
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

function mirrorToTauriLog(entry: ErrorLogEntry): void {
  if (typeof window === "undefined" || mirroringToTauri) return;
  if (entry.context?.includes("append_error_log") || entry.message.includes("append_error_log")) {
    return;
  }
  const invoke = (
    window as unknown as {
      __TAURI_INTERNALS__?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
    }
  ).__TAURI_INTERNALS__?.invoke;
  if (!invoke) return;
  mirroringToTauri = true;
  void invoke("append_error_log", {
    entry: {
      id: entry.id,
      timestamp_utc: entry.timestamp_utc,
      category: entry.category,
      message: entry.message,
      route: entry.route,
      stack: entry.stack ?? null,
      context: entry.context ?? null,
    },
  })
    .catch(() => {
      // avoid infinite recursion if Tauri log command itself fails
    })
    .finally(() => {
      mirroringToTauri = false;
    });
}

export function recordSystemBreadcrumb(event: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  breadcrumbs.push(`[${ts}] ${sanitizeDiagnosticText(event)}`);
  if (breadcrumbs.length > MAX_BREADCRUMBS) {
    breadcrumbs.shift();
  }
}

const dedupeTimestamps = new Map<string, number>();

export function logTerminalError(input: {
  category: ErrorLogCategory;
  message: string;
  stack?: string;
  context?: string;
  route?: string;
  dedupeKey?: string;
  dedupeWindowMs?: number;
}): ErrorLogEntry {
  const route =
    input.route ??
    (typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}` : "/");

  const sanitizedMsg = sanitizeDiagnosticText(input.message || "Unknown error");
  const sanitizedCtx = input.context ? sanitizeDiagnosticText(input.context) : undefined;

  if (
    /plugin:updater\|check/i.test(sanitizedMsg) ||
    /plugin:updater\|check/i.test(sanitizedCtx ?? "") ||
    /Could not fetch a valid release JSON from the remote/i.test(sanitizedMsg)
  ) {
    return {
      id: `err_ignored_${Date.now()}`,
      timestamp_utc: new Date().toISOString(),
      category: input.category,
      message: sanitizedMsg,
      route: sanitizeDiagnosticText(route),
      context: sanitizedCtx,
      breadcrumbs: [],
    };
  }

  const dedupeKey =
    input.dedupeKey ?? `${input.category}|${sanitizedCtx ?? ""}|${sanitizedMsg.slice(0, 160)}`;
  const dedupeWindow = Math.max(
    DEFAULT_DEDUPE_WINDOW_MS,
    input.dedupeWindowMs ?? (input.dedupeKey ? 30_000 : DEFAULT_DEDUPE_WINDOW_MS),
  );

  const now = Date.now();
  const lastTs = dedupeTimestamps.get(dedupeKey) ?? 0;
  if (now - lastTs < dedupeWindow) {
    const existing = readEntries().find(
      (e) => e.category === input.category && e.message === sanitizedMsg && e.context === sanitizedCtx,
    );
    if (existing) return existing;
    return {
      id: `err_deduped_${now}`,
      timestamp_utc: new Date(now).toISOString(),
      category: input.category,
      message: sanitizedMsg,
      route: sanitizeDiagnosticText(route),
      context: sanitizedCtx,
      breadcrumbs: [],
    };
  }
  dedupeTimestamps.set(dedupeKey, now);
  if (dedupeTimestamps.size > 200) {
    for (const [k, ts] of dedupeTimestamps) {
      if (now - ts > 60_000) dedupeTimestamps.delete(k);
    }
  }

  const entry: ErrorLogEntry = {
    id: `err_${now}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp_utc: new Date(now).toISOString(),
    category: input.category,
    message: sanitizedMsg,
    route: sanitizeDiagnosticText(route),
    stack: input.stack ? sanitizeDiagnosticText(input.stack) : undefined,
    context: sanitizedCtx,
    breadcrumbs: [...breadcrumbs],
  };

  const current = readEntries();
  current.unshift(entry);
  if (current.length > MAX_ENTRIES) {
    current.length = MAX_ENTRIES;
  }
  writeEntries(current);
  mirrorToTauriLog(entry);
  return entry;
}

export function getErrorLogEntries(): ErrorLogEntry[] {
  return readEntries();
}

export function clearErrorLogEntries(): void {
  writeEntries([]);
  if (typeof window !== "undefined") {
    const invoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (invoke) {
      void invoke("clear_error_log").catch(() => {});
    }
  }
}

export function subscribeErrorLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getClientRuntimeLabel(): string {
  if (typeof window === "undefined") return `SSR / v${CLIENT_VERSION}`;
  const isTauri = "__TAURI_INTERNALS__" in window;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const os = ua.includes("Mac") ? "macOS" : ua.includes("Win") ? "Windows" : "Linux";
  return `${isTauri ? "Tauri Desktop" : "Web"} v${CLIENT_VERSION} (${os})`;
}

export function formatFullErrorReport(entry: ErrorLogEntry): string {
  const lines = [
    "=== HUSEYNOVLAR TERMINAL — ERROR DIAGNOSTIC REPORT ===",
    `Время UTC: ${entry.timestamp_utc}`,
    `Версия и клиент: ${getClientRuntimeLabel()}`,
    `Тип: ${entry.category}`,
    `Маршрут (URL): ${entry.route}`,
    `Текст ошибки: ${entry.message}`,
  ];
  if (entry.context) {
    lines.push(`HTTP/WSS контекст: ${entry.context}`);
  }
  if (entry.stack) {
    lines.push("Stack Trace / Component Stack:", entry.stack);
  }
  if (entry.breadcrumbs.length > 0) {
    lines.push("Последние 5 системных событий:", ...entry.breadcrumbs.map((b) => `  - ${b}`));
  }
  return sanitizeDiagnosticText(lines.join("\n"));
}

export async function copyFullErrorReport(entry: ErrorLogEntry): Promise<boolean> {
  const text = formatFullErrorReport(entry);
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    void import("@/framework/sound-engine")
      .then(({ soundEngine }) => soundEngine.play("snapshotCopy"))
      .catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export function classifyRuntimeError(reason: unknown, fallback: ErrorLogCategory = "UI Crash"): ErrorLogCategory | null {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "");
  const name = reason instanceof Error ? reason.name : "";
  const lower = msg.toLowerCase();

  // Benign navigation / unmount cancellations should never pollute UI Crash logs
  if (
    name === "AbortError" ||
    lower.includes("the user aborted a request") ||
    lower.includes("signal is aborted") ||
    lower.includes("resizeobserver loop")
  ) {
    return null;
  }

  if (
    lower.includes("websocket") ||
    lower.includes("/ws/") ||
    lower.includes("ws reconnect") ||
    lower.includes("socket closed")
  ) {
    return "WebSocket";
  }

  if (
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("load failed") ||
    lower.includes("http 4") ||
    lower.includes("http 5") ||
    lower.includes("api error") ||
    lower.includes("/api/v1/") ||
    lower.includes("unknown treemap universe") ||
    lower.includes("timeout")
  ) {
    return "API";
  }

  if (lower.includes("tauri") || lower.includes("ipc")) {
    return "Tauri Rust";
  }

  return fallback;
}

export function installGlobalErrorHandlers(): void {
  if (handlersInstalled || typeof window === "undefined") return;
  handlersInstalled = true;

  window.addEventListener("error", (event) => {
    const err = event.error instanceof Error ? event.error : null;
    const msg = err?.message || event.message || "Uncaught window error";
    const category = classifyRuntimeError(err ?? msg, "UI Crash");
    if (!category) return;
    logTerminalError({
      category,
      message: msg,
      stack: err?.stack || `${event.filename ?? ""}:${event.lineno ?? 0}:${event.colno ?? 0}`,
      context: "window.onerror",
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const msg = reason instanceof Error ? reason.message : String(reason ?? "Unhandled promise rejection");
    const stack = reason instanceof Error ? reason.stack : undefined;
    const category = classifyRuntimeError(reason, "UI Crash");
    if (!category) return;
    logTerminalError({
      category,
      message: msg,
      stack,
      context: "window.unhandledrejection",
    });
  });
}
