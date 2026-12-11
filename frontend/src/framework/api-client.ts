import { logTerminalError } from "@/lib/error-logger";
import { exportFile } from "@/lib/export-file";
import { getDesktopSignatureHeaders, isTauriDesktop } from "@/services/tauriBridge";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "/api/v1";

const AUTH_NO_REFRESH_PATHS = [
  "/auth/login",
  "/auth/bootstrap",
  "/auth/refresh",
  "/auth/status",
  "/auth/webauthn/login/options",
  "/auth/webauthn/login/verify",
  "/auth/biometric/challenge",
  "/auth/biometric/verify",
];

let accessToken: string | null =
  typeof window !== "undefined" ? window.sessionStorage.getItem("ht_access_token") : null;

let refreshInFlight: Promise<string | null> | null = null;
let redirectingToLogin = false;

let cachedAuthScope = "anon";

function computeAuthScope(token: string | null): string {
  if (!token) return "anon";
  try {
    const parts = token.split(".");
    if (parts.length >= 2 && parts[1]) {
      const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
      const json = JSON.parse(atob(b64 + pad)) as { sub?: string; user_id?: string; role?: string };
      const uid = json.sub || json.user_id;
      if (uid) return `u:${uid}:${json.role ?? ""}`;
    }
  } catch {
    // fallback to short non-secret fingerprint
  }
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `t:${(h >>> 0).toString(36)}`;
}

if (accessToken) {
  cachedAuthScope = computeAuthScope(accessToken);
}

export function setAccessToken(token: string | null) {
  const prevScope = cachedAuthScope;
  const nextScope = computeAuthScope(token);
  accessToken = token;
  cachedAuthScope = nextScope;
  if (prevScope !== nextScope) {
    clientGetCache.clear();
    clientInFlightGet.clear();
  }
  if (typeof window !== "undefined") {
    if (token) {
      window.sessionStorage.setItem("ht_access_token", token);
      redirectingToLogin = false;
      if (isTauriDesktop()) {
        void import("@/services/tauriBridge").then(({ syncDesktopToken }) => syncDesktopToken(token)).catch(() => {});
      }
    } else {
      window.sessionStorage.removeItem("ht_access_token");
    }
  }
}

export function clearAccessToken() {
  setAccessToken(null);
}

export function getAccessToken(): string | null {
  if (!accessToken && typeof window !== "undefined") {
    const stored = window.sessionStorage.getItem("ht_access_token");
    if (stored) {
      accessToken = stored;
      cachedAuthScope = computeAuthScope(stored);
    }
  }
  return accessToken;
}

export function isAuthNoRefreshPath(path: string): boolean {
  const cleanPath = path.split("?")[0] ?? path;
  return AUTH_NO_REFRESH_PATHS.some((p) => cleanPath === p || cleanPath.endsWith(p));
}

export function isProtectedRoutePath(pathname: string): boolean {
  const clean = (pathname || "/").trim() || "/";
  return !clean.startsWith("/auth") && clean !== "/unauthorized";
}

function redirectToLoginIfProtected() {
  if (typeof window === "undefined") return;
  const pathname = window.location.pathname || "/";
  if (isProtectedRoutePath(pathname) && !redirectingToLogin) {
    redirectingToLogin = true;
    window.location.replace("/auth/v2/login");
  }
}

async function persistDesktopRefreshIfPresent(refreshToken?: string | null): Promise<void> {
  if (!refreshToken || !isTauriDesktop()) return;
  try {
    const { saveDesktopRefreshToken } = await import("@/services/tauriBridge");
    await saveDesktopRefreshToken(refreshToken);
  } catch {
    // ignore keychain errors on unsupported environments
  }
}

async function performSingleFlightRefresh(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const headers = await attachDesktopHeaders(new Headers(), "/auth/refresh");
      if (isTauriDesktop()) {
        try {
          const { getDesktopRefreshToken } = await import("@/services/tauriBridge");
          const persisted = await getDesktopRefreshToken();
          if (persisted) {
            headers.set("X-Refresh-Token", persisted);
          }
        } catch {
          // ignore
        }
      }
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: "POST",
        headers,
        credentials: "include",
      });
      if (!res.ok) {
        clearAccessToken();
        if (res.status === 401 && isTauriDesktop()) {
          // Clear Keychain ONLY on explicit 401 Invalid/Revoked refresh token
          void import("@/services/tauriBridge")
            .then(({ clearDesktopRefreshToken }) => clearDesktopRefreshToken())
            .catch(() => {});
        }
        return null;
      }
      const data = (await res.json()) as { access_token?: string; refresh_token?: string | null };
      if (data?.refresh_token) {
        await persistDesktopRefreshIfPresent(data.refresh_token);
      }
      if (data?.access_token) {
        setAccessToken(data.access_token);
        return data.access_token;
      }
      clearAccessToken();
      return null;
    } catch {
      clearAccessToken();
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

function buildHeaders(init: RequestInit, token: string | null): Headers {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type") && init.body && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

export interface WsRpcEnvelope {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  data: unknown;
}

interface PendingRpc {
  resolve: (res: WsRpcEnvelope) => void;
  reject: (err: Error) => void;
  timer: number;
}

let activeRpcSocket: WebSocket | null = null;
let wsRpcConnecting = false;
let wsOpenWaiters: Array<(ws: WebSocket | null) => void> = [];
const pendingRpcMap = new Map<string, PendingRpc>();
let rpcSeq = 0;

export function markWsRpcConnecting() {
  wsRpcConnecting = true;
}

/**
 * Registers the live WebSocket instance from `LiveSocketProvider` so all JSON API calls
 * (`apiRequest` and `apiRequestPaged`) travel over WebSocket with zero HTTP `fetch()` calls.
 */
export function registerWsRpcSocket(ws: WebSocket | null) {
  activeRpcSocket = ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    wsRpcConnecting = false;
    const waiters = wsOpenWaiters;
    wsOpenWaiters = [];
    for (const resolve of waiters) {
      resolve(ws);
    }
  } else if (!ws) {
    for (const [id, pending] of pendingRpcMap.entries()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error("WebSocket disconnected"));
      pendingRpcMap.delete(id);
    }
  }
}

export function handleWsRpcResponse(frame: Record<string, unknown>): boolean {
  if (frame.type !== "rpc_response") return false;
  const id = String(frame.id ?? "");
  const pending = pendingRpcMap.get(id);
  if (!pending) return true;
  pendingRpcMap.delete(id);
  window.clearTimeout(pending.timer);
  pending.resolve({
    status: Number(frame.status ?? 200),
    ok: Boolean(frame.ok),
    headers: (frame.headers as Record<string, string>) ?? {},
    data: frame.data,
  });
  return true;
}

function isRpcEligibleRequest(path: string, init: RequestInit): boolean {
  if (typeof window === "undefined") return false;
  if (init.body instanceof FormData || init.body instanceof Blob || init.body instanceof ArrayBuffer) return false;
  // Cookie-setting auth endpoints must use HTTP so browser stores HttpOnly Set-Cookie
  const clean = path.split("?")[0] ?? path;
  if (clean.startsWith("/auth/") || clean.startsWith("/accounts/monitoring")) return false;
  return true;
}

async function ensureWsRpcReady(path: string, init: RequestInit, timeoutMs = 4500): Promise<boolean> {
  if (!isRpcEligibleRequest(path, init)) return false;
  if (activeRpcSocket && activeRpcSocket.readyState === WebSocket.OPEN) return true;

  const onDashboard = isProtectedRoutePath(window.location.pathname || "/");
  const shouldWait =
    wsRpcConnecting ||
    (activeRpcSocket !== null && activeRpcSocket.readyState === WebSocket.CONNECTING) ||
    (onDashboard && Boolean(getAccessToken()));

  if (!shouldWait) return false;

  const ws = await new Promise<WebSocket | null>((resolve) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        wsOpenWaiters = wsOpenWaiters.filter((fn) => fn !== done);
        resolve(activeRpcSocket && activeRpcSocket.readyState === WebSocket.OPEN ? activeRpcSocket : null);
      }
    }, timeoutMs);
    const done = (sock: WebSocket | null) => {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        resolve(sock);
      }
    };
    wsOpenWaiters.push(done);
  });

  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

function makeAbortError(): Error {
  try {
    return new DOMException("The operation was aborted.", "AbortError");
  } catch {
    const err = new Error("The operation was aborted.");
    err.name = "AbortError";
    return err;
  }
}

function sendWsRpc(path: string, init: RequestInit = {}): Promise<WsRpcEnvelope> {
  return new Promise<WsRpcEnvelope>((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    if (!activeRpcSocket || activeRpcSocket.readyState !== WebSocket.OPEN) {
      reject(new Error("WebSocket not open"));
      return;
    }
    rpcSeq += 1;
    const id = `rpc_${Date.now()}_${rpcSeq}`;
    const headersObj: Record<string, string> = {};
    const h = buildHeaders(init, getAccessToken());
    h.forEach((v, k) => {
      headersObj[k] = v;
    });

    const cleanup = () => {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const timer = window.setTimeout(() => {
      if (pendingRpcMap.has(id)) {
        pendingRpcMap.delete(id);
        cleanup();
        reject(new Error("WebSocket RPC timeout"));
      }
    }, 20000);

    const onAbort = signal
      ? () => {
          if (pendingRpcMap.has(id)) {
            pendingRpcMap.delete(id);
            window.clearTimeout(timer);
            cleanup();
            reject(makeAbortError());
          }
        }
      : null;

    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    pendingRpcMap.set(id, {
      resolve: (res) => {
        cleanup();
        resolve(res);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      timer,
    });

    try {
      activeRpcSocket.send(
        JSON.stringify({
          type: "rpc",
          id,
          method: (init.method || "GET").toUpperCase(),
          path,
          headers: headersObj,
          body: typeof init.body === "string" ? init.body : null,
        }),
      );
    } catch (err) {
      pendingRpcMap.delete(id);
      window.clearTimeout(timer);
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

async function attachDesktopHeaders(headers: Headers, path: string): Promise<Headers> {
  if (!isTauriDesktop()) return headers;
  const sig = await getDesktopSignatureHeaders(`${API_BASE}${path.split("?")[0] ?? path}`);
  if (sig) {
    headers.set("X-Client-Platform", sig.x_client_platform);
    headers.set("X-App-Version", sig.x_app_version);
    headers.set("X-App-Timestamp", sig.x_app_timestamp);
    headers.set("X-App-Signature", sig.x_app_signature);
  }
  return headers;
}

export async function apiRequestRaw(path: string, init: RequestInit = {}): Promise<Response> {
  if (init.signal?.aborted) {
    throw makeAbortError();
  }
  if (path.startsWith("/accounts/monitoring") && (init.body || !["GET", "HEAD"].includes(init.method ?? "GET"))) {
    const endpoint = new URL(`${API_BASE}${path}`, window.location.href);
    if (endpoint.protocol !== "https:") throw new Error("Для подключения MT5 требуется HTTPS.");
    init = { ...init, redirect: "error", cache: "no-store" };
  }
  const token = getAccessToken();
  const headers = await attachDesktopHeaders(buildHeaders(init, token), path);
  let res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    credentials: "include",
  });

  if (res.status === 401 && !isAuthNoRefreshPath(path)) {
    const nextToken = await performSingleFlightRefresh();
    if (nextToken) {
      const retryHeaders = await attachDesktopHeaders(buildHeaders(init, nextToken), path);
      res = await fetch(`${API_BASE}${path}`, {
        ...init,
        headers: retryHeaders,
        credentials: "include",
      });
    }
    if (res.status === 401 || !nextToken) {
      clearAccessToken();
      redirectToLoginIfProtected();
    }
  }

  return res;
}

function extractRpcError(status: number, data: unknown): string {
  if (data && typeof data === "object" && "detail" in data) {
    const d = (data as { detail?: unknown }).detail;
    if (typeof d === "string") return d;
    if (d !== undefined) return JSON.stringify(d);
  }
  return `HTTP ${status}`;
}

// Short-TTL SWR strictly for catalogs, reference lists, and non-live summaries.
// MT5 Real-Time Zero-Degradation Rule: live ticks/DOM, balances/equity/PnL,
// open positions, deals, and EA/robot telemetry MUST NEVER be SWR-cached.
const GET_CACHE_STALE_MS = 15_000;
const GET_CACHE_GC_MS = 90_000;
const GET_CACHE_MAX_ENTRIES = 250;

const CACHEABLE_GET_PREFIXES = [
  "/markets",
  "/brokers",
  "/commodities",
  "/calendars",
  "/calendar",
  "/news",
  "/assets",
  "/analytics",
  "/institutional",
  "/pro-analytics",
  "/intelligence",
  "/dashboard/summary",
  "/dashboard/layout",
  "/portfolio/summary",
  "/portfolio/external",
];

const NEVER_CACHE_PATH_RE =
  /^\/(auth|profile|security|audit|sessions|robots|accounts|positions|trades|deals|orders|journal|treasury|mt5|bridge|infrastructure|containers|alerts)\b|\/(live|stream|telemetry|hud|zones|ticks|orderbook|quotes|positions|balances|equity|deals|trades|orders|kill-switch|rolling-windows|markers)\b/i;

interface ClientCacheEntry {
  path: string;
  data: unknown;
  ts: number;
}

interface SharedInFlightEntry {
  promise: Promise<unknown>;
  controller: AbortController;
  subscribers: number;
}

const clientGetCache = new Map<string, ClientCacheEntry>();
const clientInFlightGet = new Map<string, SharedInFlightEntry>();

function buildScopedCacheKey(path: string): string {
  return `${cachedAuthScope}::${path}`;
}

function isCacheableGetPath(path: string): boolean {
  const clean = path.split("?")[0] ?? path;
  if (NEVER_CACHE_PATH_RE.test(clean)) return false;
  return CACHEABLE_GET_PREFIXES.some(
    (prefix) => clean === prefix || clean.startsWith(`${prefix}/`),
  );
}

function setClientCache(key: string, path: string, data: unknown): void {
  if (clientGetCache.size >= GET_CACHE_MAX_ENTRIES && !clientGetCache.has(key)) {
    const oldest = clientGetCache.keys().next().value;
    if (oldest !== undefined) clientGetCache.delete(oldest);
  }
  clientGetCache.set(key, { path, data, ts: Date.now() });
}

export function invalidateApiCache(prefix?: string): void {
  if (!prefix) {
    clientGetCache.clear();
    return;
  }
  for (const [key, entry] of clientGetCache.entries()) {
    if (entry.path === prefix || entry.path.startsWith(`${prefix}/`) || entry.path.startsWith(`${prefix}?`) || entry.path.startsWith(prefix)) {
      clientGetCache.delete(key);
    }
  }
}

/**
 * Targeted cache invalidation driven by live WebSocket events so catalog/summary
 * SWR entries stay fresh immediately after trades, account updates, or CRUD changes.
 */
export function invalidateApiCacheByEvent(eventType: string, data?: Record<string, unknown>): void {
  switch (eventType) {
    case "ledger.updated":
      invalidateApiCache("/balance-ledger");
      invalidateApiCache("/accounts");
      invalidateApiCache("/assets");
      invalidateApiCache("/robots");
      invalidateApiCache("/journal");
      invalidateApiCache("/treasury");
      invalidateApiCache("/analytics");
      invalidateApiCache("/portfolio");
      break;
    case "trade_event":
    case "account_update":
    case "positions_update":
    case "ea_telemetry_update":
    case "robot_state":
    case "robot_state_update":
    case "treasury_update":
      invalidateApiCache("/analytics");
      invalidateApiCache("/pro-analytics");
      invalidateApiCache("/dashboard");
      invalidateApiCache("/portfolio");
      break;
    case "breaking_news":
      invalidateApiCache("/news");
      break;
    case "calendar_alert":
      invalidateApiCache("/calendars");
      invalidateApiCache("/calendar");
      break;
    case "entity.changed": {
      const entity = String(data?.entity ?? data?.domain ?? "").toLowerCase();
      if (entity.includes("broker")) {
        invalidateApiCache("/brokers");
        invalidateApiCache("/analytics");
      } else if (entity.includes("portfolio") || entity.includes("external_portfolio")) {
        invalidateApiCache("/portfolio");
        invalidateApiCache("/dashboard");
        invalidateApiCache("/analytics");
      } else if (entity.includes("asset") || entity.includes("market") || entity.includes("ticker")) {
        invalidateApiCache("/assets");
        invalidateApiCache("/markets");
      } else if (entity === "trade") {
        for (const path of ["/assets", "/journal", "/treasury", "/accounts", "/analytics", "/pro-analytics", "/dashboard", "/portfolio"]) {
          invalidateApiCache(path);
        }
      } else if (entity.includes("account") || entity.includes("robot")) {
        invalidateApiCache("/analytics");
        invalidateApiCache("/dashboard");
        invalidateApiCache("/portfolio");
      } else if (entity.includes("news")) {
        invalidateApiCache("/news");
      } else if (entity.includes("calendar")) {
        invalidateApiCache("/calendars");
        invalidateApiCache("/calendar");
      } else if (entity.includes("dashboard") || entity.includes("layout")) {
        invalidateApiCache("/dashboard");
      }
      break;
    }
    default:
      break;
  }
}

function attachCallerSignal<T>(entry: SharedInFlightEntry, callerSignal?: AbortSignal | null): Promise<T> {
  entry.subscribers += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0) {
        entry.controller.abort();
      }
      reject(makeAbortError());
    };

    if (callerSignal) {
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }

    entry.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
        resolve(val as T);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function fetchApiRequestUncached<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (init.signal?.aborted) {
    throw makeAbortError();
  }
  const method = (init.method || "GET").toUpperCase();
  if (await ensureWsRpcReady(path, init)) {
    try {
      let rpcRes = await sendWsRpc(path, init);
      if (rpcRes.status === 401 && !isAuthNoRefreshPath(path)) {
        const nextToken = await performSingleFlightRefresh();
        if (nextToken && (await ensureWsRpcReady(path, init, 2500))) {
          rpcRes = await sendWsRpc(path, init);
        } else if (!nextToken) {
          clearAccessToken();
          redirectToLoginIfProtected();
        }
      }
      if (!rpcRes.ok) {
        const detail = extractRpcError(rpcRes.status, rpcRes.data);
        if (rpcRes.status >= 400) {
          logTerminalError({
            category: "API",
            message: `${method} ${path} → HTTP ${rpcRes.status}: ${detail}`,
            context: `WS-RPC ${method} ${path} (${rpcRes.status})`,
          });
        }
        throw new Error(detail);
      }
      if (rpcRes.status === 204) return undefined as T;
      return rpcRes.data as T;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      // Only fall back to HTTP if the WebSocket transport itself dropped mid-flight
      if (
        !(err instanceof Error) ||
        (!err.message.includes("WebSocket") && !err.message.includes("RPC timeout"))
      ) {
        throw err;
      }
    }
  }

  const res = await apiRequestRaw(path, init);

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.detail) {
        detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
      }
    } catch {
      // ignore non-JSON error body
    }
    if (res.status >= 400) {
      logTerminalError({
        category: "API",
        message: `${method} ${path} → HTTP ${res.status}: ${detail}`,
        context: `HTTP ${method} ${API_BASE}${path} (${res.status})`,
      });
    }
    throw new Error(detail);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || "GET").toUpperCase();

  if (method !== "GET") {
    const result = await fetchApiRequestUncached<T>(path, init);
    // Invalidate matching domain prefix so mutations never leave stale tab data
    const rootSegment = `/${path.split("/").filter(Boolean)[0] ?? ""}`;
    if (rootSegment.length > 1) invalidateApiCache(rootSegment);
    return result;
  }

  if (init.signal?.aborted) {
    throw makeAbortError();
  }

  const cacheKey = buildScopedCacheKey(path);
  const cacheable = init.cache !== "no-store" && isCacheableGetPath(path);

  if (cacheable && !init.signal) {
    const now = Date.now();
    const cached = clientGetCache.get(cacheKey);
    if (cached) {
      const age = now - cached.ts;
      if (age < GET_CACHE_STALE_MS) {
        return cached.data as T;
      }
      if (age < GET_CACHE_GC_MS) {
        // Stale-while-revalidate: return cached snapshot immediately and refresh in background
        if (!clientInFlightGet.has(cacheKey)) {
          const controller = new AbortController();
          const bgPromise = fetchApiRequestUncached<T>(path, { ...init, signal: controller.signal })
            .then((fresh) => {
              if (buildScopedCacheKey(path) === cacheKey) {
                setClientCache(cacheKey, path, fresh);
              }
              return fresh;
            })
            .catch(() => cached.data)
            .finally(() => {
              if (clientInFlightGet.get(cacheKey)?.promise === bgPromise) {
                clientInFlightGet.delete(cacheKey);
              }
            });
          clientInFlightGet.set(cacheKey, { promise: bgPromise, controller, subscribers: 0 });
        }
        return cached.data as T;
      }
      clientGetCache.delete(cacheKey);
    }
  }

  // In-flight deduplication for ALL identical concurrent GETs (scoped by user)
  const existingInFlight = clientInFlightGet.get(cacheKey);
  if (existingInFlight) {
    return attachCallerSignal<T>(existingInFlight, init.signal);
  }

  const sharedController = new AbortController();
  const reqPromise = fetchApiRequestUncached<T>(path, { ...init, signal: sharedController.signal })
    .then((fresh) => {
      if (cacheable && buildScopedCacheKey(path) === cacheKey) {
        setClientCache(cacheKey, path, fresh);
      }
      return fresh;
    })
    .finally(() => {
      if (clientInFlightGet.get(cacheKey)?.promise === reqPromise) {
        clientInFlightGet.delete(cacheKey);
      }
    });

  const entry: SharedInFlightEntry = {
    promise: reqPromise,
    controller: sharedController,
    subscribers: 0,
  };
  clientInFlightGet.set(cacheKey, entry);
  return attachCallerSignal<T>(entry, init.signal);
}

function extractFilename(contentDisposition: string | null, fallback: string): string {
  if (!contentDisposition) return fallback;
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const basicMatch = /filename="?([^";]+)"?/i.exec(contentDisposition);
  if (basicMatch?.[1]) return basicMatch[1].trim();
  return fallback;
}

export async function apiDownload(path: string, fallbackFilename: string): Promise<string> {
  const res = await apiRequestRaw(path, { method: "GET" });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.detail) detail = String(data.detail);
    } catch {
      // ignore non-JSON
    }
    logTerminalError({
      category: "API",
      message: `GET ${path} (download) → HTTP ${res.status}: ${detail}`,
      context: `HTTP GET ${API_BASE}${path} (${res.status})`,
    });
    throw new Error(detail);
  }
  const blob = await res.blob();
  const filename = extractFilename(res.headers.get("Content-Disposition"), fallbackFilename);
  await exportFile(blob, filename, blob.type || "application/octet-stream");
  return filename;
}

export async function getDirectDownloadUrl(path: string): Promise<string> {
  const res = await apiRequest<{ dl_token: string; expires_in?: number }>("/auth/download-token", {
    method: "POST",
  });
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const fullPath = path.startsWith("/api/") ? path : `${API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
  const sep = fullPath.includes("?") ? "&" : "?";
  return `${origin}${fullPath}${sep}dl_token=${encodeURIComponent(res.dl_token)}`;
}

export interface AuthTokenResponse {
  access_token: string;
  token_type: string;
  user_id: string;
  username: string;
  role: string;
  totp_enabled: boolean;
  refresh_token?: string | null;
}

export const authApi = {
  status: () => apiRequest<{ initialized: boolean }>("/auth/status"),
  bootstrap: async (payload: { username: string; email: string; password: string; display_name: string }) => {
    const res = await apiRequest<AuthTokenResponse>("/auth/bootstrap", { method: "POST", body: JSON.stringify(payload) });
    await persistDesktopRefreshIfPresent(res.refresh_token);
    return res;
  },
  login: async (payload: { username: string; password: string; totp_code?: string }) => {
    const res = await apiRequest<AuthTokenResponse>("/auth/login", { method: "POST", body: JSON.stringify(payload) });
    await persistDesktopRefreshIfPresent(res.refresh_token);
    return res;
  },
  refresh: () => performSingleFlightRefresh(),
  logout: async () => {
    try {
      return await apiRequest<{ status: string }>("/auth/logout", { method: "POST" });
    } finally {
      clearAccessToken();
      if (isTauriDesktop()) {
        const { clearDesktopRefreshToken, clearDesktopSession } = await import("@/services/tauriBridge");
        await clearDesktopRefreshToken().catch(() => {});
        await clearDesktopSession();
      }
    }
  },
  webauthnLoginOptions: (username?: string) =>
    apiRequest<{ challenge_key: string; options: Record<string, unknown> }>("/auth/webauthn/login/options", {
      method: "POST",
      body: JSON.stringify({ username: username || null }),
    }),
  webauthnLoginVerify: async (challenge_key: string, credential: unknown) => {
    const res = await apiRequest<AuthTokenResponse>("/auth/webauthn/login/verify", {
      method: "POST",
      body: JSON.stringify({ challenge_key, credential }),
    });
    await persistDesktopRefreshIfPresent(res.refresh_token);
    return res;
  },
  biometricRegister: (payload: {
    device_id: string;
    public_key_b64: string;
    platform: string;
    device_name: string;
  }) =>
    apiRequest<{ ok: boolean; device_id: string }>("/auth/biometric/register", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  biometricUnregister: (device_id: string) =>
    apiRequest<{ ok: boolean; deleted: boolean }>(`/auth/biometric/device/${encodeURIComponent(device_id)}`, {
      method: "DELETE",
    }),
  biometricChallenge: (device_id: string) =>
    apiRequest<{ challenge_key: string; challenge: string }>("/auth/biometric/challenge", {
      method: "POST",
      body: JSON.stringify({ device_id }),
    }),
  biometricVerify: async (payload: { device_id: string; challenge_key: string; signature_b64: string }) => {
    const res = await apiRequest<AuthTokenResponse>("/auth/biometric/verify", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    await persistDesktopRefreshIfPresent(res.refresh_token);
    return res;
  },
  biometric2faVerify: (payload: { device_id: string; challenge: string; signature_b64: string; action?: string }) =>
    apiRequest<{ ok: boolean; verification_method: string }>("/auth/biometric/2fa-verify", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};

export interface PagedResult<T> {
  items: T[];
  total: number;
}

/** GET a list endpoint that returns a plain array plus X-Total-Count header (over WebSocket RPC when connected). */
export async function apiRequestPaged<T>(path: string, page: number, pageSize: number): Promise<PagedResult<T>> {
  const sep = path.includes("?") ? "&" : "?";
  const fullPath = `${path}${sep}limit=${pageSize}&offset=${(page - 1) * pageSize}`;
  const init: RequestInit = { method: "GET" };

  if (await ensureWsRpcReady(fullPath, init)) {
    try {
      let rpcRes = await sendWsRpc(fullPath, init);
      if (rpcRes.status === 401 && !isAuthNoRefreshPath(fullPath)) {
        const nextToken = await performSingleFlightRefresh();
        if (nextToken && (await ensureWsRpcReady(fullPath, init, 2500))) {
          rpcRes = await sendWsRpc(fullPath, init);
        } else if (!nextToken) {
          clearAccessToken();
          redirectToLoginIfProtected();
        }
      }
      if (!rpcRes.ok) {
        throw new Error(extractRpcError(rpcRes.status, rpcRes.data));
      }
      const list = Array.isArray(rpcRes.data) ? (rpcRes.data as T[]) : [];
      const header = Number(rpcRes.headers["x-total-count"]);
      return { items: list, total: Number.isFinite(header) && header > 0 ? header : list.length };
    } catch (err) {
      if (
        !(err instanceof Error) ||
        (!err.message.includes("WebSocket") && !err.message.includes("RPC timeout"))
      ) {
        throw err;
      }
    }
  }

  const res = await apiRequestRaw(fullPath, init);
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.detail) detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(detail);
  }
  const items = (await res.json()) as T[];
  const list = Array.isArray(items) ? items : [];
  const header = Number(res.headers.get("X-Total-Count"));
  return { items: list, total: Number.isFinite(header) && header > 0 ? header : list.length };
}
