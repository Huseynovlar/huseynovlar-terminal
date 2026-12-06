import { logTerminalError } from "@/lib/error-logger";

export interface VpnStatusResult {
  connected: boolean;
  latency_ms?: number | null;
  endpoint?: string;
  message: string;
}

export interface DesktopUpdateInfo {
  version: string;
  notes: string;
  pubDate?: string;
}

export interface BiometricDeviceRegistration {
  device_id: string;
  public_key_b64: string;
  platform: string;
  device_name: string;
}

export interface DesktopSignatureHeaders {
  x_client_platform: string;
  x_app_version: string;
  x_app_timestamp: string;
  x_app_signature: string;
}

export interface BiometricStatus {
  available: boolean;
  enrolled: boolean;
  device_id: string | null;
  platform: string;
}

export interface SaveExportResult {
  path: string | null;
  cancelled: boolean;
}

export interface TraySyncState {
  is_authenticated?: boolean;
  keep_awake: boolean;
  sound_enabled: boolean;
  privacy_mode: boolean;
  theme_mode: "system" | "dark" | "light";
  env_mode: "real" | "demo" | "all";
  pip_open: boolean;
}

export interface DesktopSessionState {
  revision: number;
  authenticated: boolean;
  is_locked: boolean;
  privacy_mode: boolean;
  token?: string | null;
}

export async function getDesktopSessionState(): Promise<DesktopSessionState> {
  return invokeLogged<DesktopSessionState>("get_desktop_session_state");
}

export async function getDesktopWindowLabel(): Promise<string> {
  return invokeLogged<string>("get_desktop_window_label");
}

export async function getDesktopTransportOwner(): Promise<string> {
  if (!isTauriDesktop()) return "main";
  try {
    return await invokeLogged<string>("get_desktop_transport_owner");
  } catch {
    return "main";
  }
}

export async function focusMainWindow(): Promise<void> {
  if (isTauriDesktop()) await invokeLogged<void>("focus_main_window");
}

export async function syncDesktopToken(token: string): Promise<void> {
  await invokeLogged<void>("set_desktop_session_token", { token });
}

export async function restoreLockedDesktopSession(token: string): Promise<DesktopSessionState | null> {
  if (!isTauriDesktop()) return null;
  return invokeLogged<DesktopSessionState>("restore_locked_desktop_session", { token });
}

export async function setAppLockState(locked: boolean): Promise<DesktopSessionState | null> {
  if (!isTauriDesktop()) return null;
  return invokeLogged<DesktopSessionState>("set_app_lock_state", { locked });
}

export async function unlockDesktopSession(token: string): Promise<void> {
  if (isTauriDesktop()) await invokeLogged<void>("unlock_desktop_session", { token });
}

export async function lockDesktopSession(): Promise<void> {
  if (isTauriDesktop()) await invokeLogged<DesktopSessionState>("set_app_lock_state", { locked: true });
}

export async function clearDesktopSession(): Promise<void> {
  if (isTauriDesktop()) await invokeLogged<void>("clear_desktop_session");
}

export async function syncDesktopPrivacy(enabled: boolean): Promise<void> {
  if (isTauriDesktop()) await invokeLogged<void>("set_desktop_privacy_mode", { enabled });
}

export interface TouchBarPayload {
  mode?: "locked" | "general" | "asset";
  symbol: string;
  price: string;
  change_pct: number;
  timeframe: string;
  in_watchlist?: boolean;
  privacy_mode?: boolean;
  muted: boolean;
  locked: boolean;
  is_authenticated?: boolean;
  equity_text?: string;
  wss_connected?: boolean;
}

export type HapticPattern = "alignment" | "level_change" | "generic";
export type TickerSyncGroup = "none" | "blue" | "green" | "amber" | "purple";

type TauriInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface TauriInternals {
  invoke?: TauriInvokeFn;
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
}

const DEFAULT_HEALTH_URL = "https://terminal.huseynovlar.org/healthz";

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === "function" ? internals : null;
}

function getTauriInvoke(): TauriInvokeFn | null {
  return getTauriInternals()?.invoke ?? null;
}

export function isTauriDesktop(): boolean {
  return getTauriInvoke() !== null;
}

function logTauriInvokeError(cmd: string, err: unknown, extraContext?: string): void {
  const msg = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  const isAcl = /not allowed|acl|capability|permission|forbidden|unauthorized|scope/i.test(msg);
  logTerminalError({
    category: "Tauri Rust",
    message: isAcl ? `Tauri ACL/Capability error in ${cmd}: ${msg}` : `Rust command ${cmd} failed: ${msg}`,
    stack,
    context: extraContext ? `invoke(${cmd}) · ${extraContext}` : `invoke(${cmd})`,
    dedupeKey: `tauri:${cmd}:${msg.slice(0, 120)}`,
    dedupeWindowMs: 30_000,
  });
}

async function invokeLogged<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    throw new Error(`Tauri command "${cmd}" is only available in Desktop App`);
  }
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    logTauriInvokeError(cmd, err);
    throw err;
  }
}

/**
 * Subscribe to a Tauri v2 backend event safely without requiring `withGlobalTauri: true`.
 */
export async function listenTauriEvent<T = unknown>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  const internals = getTauriInternals();
  if (!internals?.invoke || !internals.transformCallback) {
    return () => {};
  }
  try {
    const callbackId = internals.transformCallback((raw: unknown) => {
      const evt = raw as { payload?: T };
      handler(evt?.payload as T);
    });
    const eventId = await internals.invoke<number>("plugin:event|listen", {
      event,
      target: { kind: "Any" },
      handler: callbackId,
    });
    return () => {
      void internals.invoke?.("plugin:event|unlisten", { event, eventId }).catch(() => {});
    };
  } catch (err) {
    logTauriInvokeError("plugin:event|listen", err, `event=${event}`);
    return () => {};
  }
}

async function checkHealthOverHttp(endpoint: string, invokeError?: unknown): Promise<VpnStatusResult> {
  const started = performance.now();
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 5000);

  try {
    const resp = await fetch(endpoint, {
      method: "GET",
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (resp.ok) {
      return {
        connected: true,
        latency_ms: Math.round(performance.now() - started),
        endpoint,
        message: "Сервер доступен — /healthz вернул успешный ответ",
      };
    }
    return {
      connected: false,
      endpoint,
      message: `Сервер ответил HTTP ${resp.status} на ${endpoint}`,
    };
  } catch (error) {
    const reason =
      error instanceof Error
        ? error.name === "AbortError"
          ? "превышено время ожидания 5 секунд"
          : error.message
        : String(error);
    const nativeReason = invokeError
      ? ` Не удалось выполнить нативную проверку: ${invokeError instanceof Error ? invokeError.message : String(invokeError)}.`
      : "";
    return {
      connected: false,
      endpoint,
      message: `Не удалось обратиться к ${endpoint}: ${reason}.${nativeReason}`,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkVpnStatus(endpoint?: string): Promise<VpnStatusResult> {
  const target = endpoint ?? DEFAULT_HEALTH_URL;
  const invoke = getTauriInvoke();

  if (invoke) {
    try {
      const nativeResult = await invoke<VpnStatusResult>("check_vpn_status", { endpoint: target });
      if (nativeResult.connected) return nativeResult;
      const webResult = await checkHealthOverHttp(target);
      if (webResult.connected) return webResult;
      return {
        ...webResult,
        message: `Нативная проверка: ${nativeResult.message}. Проверка WebView: ${webResult.message}`,
      };
    } catch (err) {
      return checkHealthOverHttp(target, err);
    }
  }

  return checkHealthOverHttp(endpoint ?? "/healthz");
}

export async function setNativeKeepAwake(enabled: boolean): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("set_keep_awake", { enabled });
  } catch {
    try {
      return await invoke<boolean>("get_keep_awake");
    } catch {
      return false;
    }
  }
}

export async function syncNativeWindowTheme(mode: "dark" | "light" | "system"): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("set_all_windows_theme", { mode: mode === "system" ? null : mode });
  } catch {
    try {
      await invoke("plugin:window|set_theme", {
        label: "main",
        value: mode === "system" ? null : mode,
      });
    } catch {
      // ignore
    }
  }
}

export async function toggleNativeFullscreen(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      const current = await invoke<boolean>("plugin:window|is_fullscreen", { label: "main" });
      await invoke("plugin:window|set_fullscreen", { label: "main", value: !current });
      return !current;
    } catch {
      // fall through
    }
  }
  if (typeof document === "undefined") return false;
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      return true;
    }
    await document.exitFullscreen();
    return false;
  } catch {
    return Boolean(document.fullscreenElement);
  }
}

// --- Secure Keychain & Biometrics (Section 1) ---

export async function secureStoreSet(key: string, value: string): Promise<void> {
  if (!isTauriDesktop()) return;
  await invokeLogged("secure_store_set", { key, value });
}

export async function secureStoreGet(key: string): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  return await invokeLogged<string | null>("secure_store_get", { key });
}

export async function secureStoreDelete(key: string): Promise<void> {
  if (!isTauriDesktop()) return;
  await invokeLogged("secure_store_delete", { key });
}

const KEYCHAIN_REFRESH_KEY = "desktop_session_refresh_token";

export async function saveDesktopRefreshToken(token: string): Promise<void> {
  if (!isTauriDesktop() || !token.trim()) return;
  try {
    await invokeLogged("desktop_save_refresh_token", { token: token.trim() });
  } catch {
    await secureStoreSet(KEYCHAIN_REFRESH_KEY, token.trim()).catch(() => {});
  }
}

export async function getDesktopRefreshToken(): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  try {
    const val = await invokeLogged<string | null>("desktop_get_refresh_token");
    if (val && val.trim()) return val.trim();
  } catch {
    // fallback to generic secure_store_get
  }
  try {
    const val = await secureStoreGet(KEYCHAIN_REFRESH_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export async function clearDesktopRefreshToken(): Promise<void> {
  if (!isTauriDesktop()) return;
  try {
    await invokeLogged("desktop_clear_refresh_token");
  } catch {
    await secureStoreDelete(KEYCHAIN_REFRESH_KEY).catch(() => {});
  }
}

const BIO_ENROLLED_CACHE_KEY = "ht_desktop_bio_enrolled_v1";

export function getCachedBiometricEnrolled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(BIO_ENROLLED_CACHE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setCachedBiometricEnrolled(enrolled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enrolled) {
      window.localStorage.setItem(BIO_ENROLLED_CACHE_KEY, "1");
    } else {
      window.localStorage.removeItem(BIO_ENROLLED_CACHE_KEY);
    }
  } catch {
    // ignore
  }
}

export async function biometricStatus(): Promise<BiometricStatus> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    return { available: false, enrolled: false, device_id: null, platform: "web" };
  }
  try {
    const st = await invoke<BiometricStatus>("biometric_status");
    if (st.enrolled) {
      setCachedBiometricEnrolled(true);
      return st;
    }
    const hasKey = await biometricHasKey();
    if (hasKey) {
      setCachedBiometricEnrolled(true);
      return { ...st, available: true, enrolled: true };
    }
    return st;
  } catch {
    const hasKey = await biometricHasKey();
    const cached = getCachedBiometricEnrolled();
    const enrolled = hasKey || cached;
    if (hasKey) setCachedBiometricEnrolled(true);
    return { available: enrolled, enrolled, device_id: null, platform: "desktop" };
  }
}

export async function biometricHasKey(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("biometric_has_key");
  } catch {
    return false;
  }
}

export async function biometricRegisterDevice(deviceName?: string): Promise<BiometricDeviceRegistration> {
  const reg = await invokeLogged<BiometricDeviceRegistration>("biometric_register_device", {
    deviceName: deviceName ?? null,
  });
  setCachedBiometricEnrolled(true);
  return reg;
}

export async function biometricSignChallenge(challenge: string, reason?: string): Promise<string> {
  return await invokeLogged<string>("biometric_sign_challenge", {
    challenge,
    reason: reason ?? null,
  });
}

export async function biometricAuthenticate(challenge?: string, reason?: string): Promise<string> {
  return await invokeLogged<string>("biometric_authenticate", {
    challenge: challenge ?? null,
    reason: reason ?? null,
  });
}

export async function biometricGetDeviceId(): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<string | null>("biometric_get_device_id");
  } catch {
    return null;
  }
}

export async function biometricDeleteKey(): Promise<void> {
  if (!isTauriDesktop()) return;
  await invokeLogged("biometric_delete_key");
  setCachedBiometricEnrolled(false);
}

export async function biometricReset(): Promise<void> {
  if (!isTauriDesktop()) return;
  await invokeLogged("biometric_reset");
  setCachedBiometricEnrolled(false);
}

// --- Desktop Signature Headers (Section 2) ---

let cachedSigHeaders: { headers: DesktopSignatureHeaders; expiresAt: number } | null = null;

export async function getDesktopSignatureHeaders(path?: string): Promise<DesktopSignatureHeaders | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  const now = Date.now();
  if (!path && cachedSigHeaders && now < cachedSigHeaders.expiresAt) {
    return cachedSigHeaders.headers;
  }
  const targetPath = path ?? "/api/v1";
  try {
    const headers = await invoke<DesktopSignatureHeaders>("get_desktop_signature_headers", {
      path: targetPath,
    });
    if (!path) {
      cachedSigHeaders = { headers, expiresAt: now + 60_000 };
    }
    return headers;
  } catch (err) {
    logTauriInvokeError("get_desktop_signature_headers", err, `path=${targetPath}`);
    return null;
  }
}

// --- Apple Touch Bar & Force Touch Haptics (Section 4 & OPT-3 Section 2) ---

const TOUCHBAR_PRICE_COALESCE_MS = 300;
let lastSentTouchBar: TouchBarPayload | null = null;
let pendingTouchBar: TouchBarPayload | null = null;
let touchBarInFlight = false;
let touchBarTimer: number | null = null;
let lastTouchBarSentAt = 0;

function touchBarPayloadsEqual(a: TouchBarPayload | null, b: TouchBarPayload): boolean {
  if (!a) return false;
  return (
    a.mode === b.mode &&
    a.symbol === b.symbol &&
    a.price === b.price &&
    a.change_pct === b.change_pct &&
    a.timeframe === b.timeframe &&
    Boolean(a.in_watchlist) === Boolean(b.in_watchlist) &&
    Boolean(a.privacy_mode) === Boolean(b.privacy_mode) &&
    Boolean(a.muted) === Boolean(b.muted) &&
    Boolean(a.locked) === Boolean(b.locked) &&
    Boolean(a.is_authenticated) === Boolean(b.is_authenticated) &&
    (a.equity_text ?? "") === (b.equity_text ?? "") &&
    Boolean(a.wss_connected) === Boolean(b.wss_connected)
  );
}

function isTouchBarStructuralChange(prev: TouchBarPayload | null, next: TouchBarPayload): boolean {
  if (!prev) return true;
  return (
    prev.mode !== next.mode ||
    prev.symbol !== next.symbol ||
    prev.timeframe !== next.timeframe ||
    Boolean(prev.locked) !== Boolean(next.locked) ||
    Boolean(prev.privacy_mode) !== Boolean(next.privacy_mode) ||
    Boolean(prev.is_authenticated) !== Boolean(next.is_authenticated) ||
    Boolean(prev.in_watchlist) !== Boolean(next.in_watchlist) ||
    Boolean(prev.muted) !== Boolean(next.muted) ||
    Boolean(prev.wss_connected) !== Boolean(next.wss_connected)
  );
}

async function flushTouchBarNow(payload: TouchBarPayload): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  if (touchBarPayloadsEqual(lastSentTouchBar, payload)) return;

  touchBarInFlight = true;
  lastSentTouchBar = { ...payload };
  lastTouchBarSentAt = Date.now();
  try {
    await invoke("update_touchbar", { payload });
  } catch (err) {
    logTauriInvokeError("update_touchbar", err);
  } finally {
    touchBarInFlight = false;
    if (pendingTouchBar) {
      const next = pendingTouchBar;
      pendingTouchBar = null;
      if (!touchBarPayloadsEqual(lastSentTouchBar, next)) {
        const structural = isTouchBarStructuralChange(lastSentTouchBar, next);
        if (structural) {
          void flushTouchBarNow(next);
        } else {
          const elapsed = Date.now() - lastTouchBarSentAt;
          const delay = Math.max(0, TOUCHBAR_PRICE_COALESCE_MS - elapsed);
          if (delay === 0) {
            void flushTouchBarNow(next);
          } else if (typeof window !== "undefined") {
            pendingTouchBar = next;
            if (touchBarTimer !== null) window.clearTimeout(touchBarTimer);
            touchBarTimer = window.setTimeout(() => {
              touchBarTimer = null;
              const queued = pendingTouchBar;
              pendingTouchBar = null;
              if (queued) void flushTouchBarNow(queued);
            }, delay);
          }
        }
      }
    }
  }
}

export async function updateTouchBar(payload: TouchBarPayload): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;

  // Skip completely if identical to last sent or already queued payload
  if (pendingTouchBar && touchBarPayloadsEqual(pendingTouchBar, payload)) return;
  if (!pendingTouchBar && touchBarPayloadsEqual(lastSentTouchBar, payload)) return;

  const structural = isTouchBarStructuralChange(lastSentTouchBar, payload);

  if (touchBarInFlight) {
    // Keep only 1 latest pending payload (never pile up parallel invokes)
    pendingTouchBar = { ...payload };
    return;
  }

  if (structural) {
    if (touchBarTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(touchBarTimer);
      touchBarTimer = null;
    }
    pendingTouchBar = null;
    await flushTouchBarNow(payload);
    return;
  }

  // Price / equity text-only update: coalesce to ~300ms before IPC
  const elapsed = Date.now() - lastTouchBarSentAt;
  if (elapsed >= TOUCHBAR_PRICE_COALESCE_MS) {
    if (touchBarTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(touchBarTimer);
      touchBarTimer = null;
    }
    pendingTouchBar = null;
    await flushTouchBarNow(payload);
    return;
  }

  pendingTouchBar = { ...payload };
  if (touchBarTimer === null && typeof window !== "undefined") {
    const delay = Math.max(50, TOUCHBAR_PRICE_COALESCE_MS - elapsed);
    touchBarTimer = window.setTimeout(() => {
      touchBarTimer = null;
      const queued = pendingTouchBar;
      pendingTouchBar = null;
      if (queued) void flushTouchBarNow(queued);
    }, delay);
  }
}

export async function triggerHaptic(pattern: HapticPattern = "alignment"): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("trigger_haptic", { pattern });
  } catch (err) {
    logTauriInvokeError("trigger_haptic", err);
  }
}

export async function setHapticsEnabled(enabled: boolean): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("set_haptics_enabled", { enabled });
  } catch (err) {
    logTauriInvokeError("set_haptics_enabled", err);
    return enabled;
  }
}

// --- System Tray, Menu Bar Popover, PiP, Multi-Window & Dock (Section 5) ---

export async function syncTrayState(state: TraySyncState): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("sync_tray_state", { state });
  } catch (err) {
    logTauriInvokeError("sync_tray_state", err);
  }
}

export async function updateMenubarTicker(title: string): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("update_menubar_ticker", { title });
  } catch (err) {
    logTauriInvokeError("update_menubar_ticker", err);
  }
}

export async function openMonitorWindow(route?: string): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  return openDesktopWindowOnce("open_monitor_window", route);
}

let windowOpenPending = false;
let lastWindowOpenAt = 0;
async function openDesktopWindowOnce(command: string, route?: string): Promise<string | null> {
  if (windowOpenPending || Date.now() - lastWindowOpenAt < 650) return null;
  windowOpenPending = true;
  lastWindowOpenAt = Date.now();
  try {
    return await invokeLogged<string>(command, { route: route ?? null });
  } finally {
    windowOpenPending = false;
  }
}

export async function gatherWindowsToPrimary(): Promise<number> {
  const invoke = getTauriInvoke();
  if (!invoke) return 0;
  try {
    return await invoke<number>("gather_windows_to_primary");
  } catch (err) {
    logTauriInvokeError("gather_windows_to_primary", err);
    return 0;
  }
}

export async function setPipWindowVisible(visible: boolean, symbol?: string): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("set_pip_window_visible", { visible, symbol: symbol ?? null });
  } catch (err) {
    logTauriInvokeError("set_pip_window_visible", err);
    return false;
  }
}

export async function setWindowLinkGroup(group: TickerSyncGroup): Promise<TickerSyncGroup> {
  const invoke = getTauriInvoke();
  if (!invoke) return group;
  try {
    const res = await invoke<string>("set_window_link_group", { group });
    return (res as TickerSyncGroup) || group;
  } catch (err) {
    logTauriInvokeError("set_window_link_group", err);
    return group;
  }
}

export async function getWindowLinkGroup(): Promise<TickerSyncGroup> {
  const invoke = getTauriInvoke();
  if (!invoke) return "none";
  try {
    const res = await invoke<string>("get_window_link_group");
    return (res as TickerSyncGroup) || "none";
  } catch (err) {
    logTauriInvokeError("get_window_link_group", err);
    return "none";
  }
}

export async function broadcastTickerGroup(
  group: TickerSyncGroup,
  symbol: string,
  sourceWindow = "main",
): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke || group === "none") return;
  try {
    await invoke("broadcast_ticker_group", { group, symbol, sourceWindow });
  } catch (err) {
    logTauriInvokeError("broadcast_ticker_group", err);
  }
}

export async function relaySharedWsEvent(channel: string, payload: unknown): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("relay_ws_event", { channel, payload });
  } catch (err) {
    logTauriInvokeError("relay_ws_event", err, `channel=${channel}`);
  }
}

export async function relayTransportControl(payload: Record<string, unknown>): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("relay_transport_control", { payload });
  } catch (err) {
    logTauriInvokeError("relay_transport_control", err);
  }
}

export async function setDockBadge(count: number | null): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("set_dock_badge", { count });
  } catch (err) {
    logTauriInvokeError("set_dock_badge", err);
  }
}

export async function requestCriticalAttention(): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("request_critical_attention");
  } catch (err) {
    logTauriInvokeError("request_critical_attention", err);
  }
}

// --- External Links, Native File Save & Updater (Sections 3, 7) ---

export async function openExternalWindow(url: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url, typeof window !== "undefined" ? window.location.href : undefined);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const invoke = getTauriInvoke();
  if (!invoke) {
    if (typeof window !== "undefined") window.open(parsed.href, "_blank", "noopener,noreferrer");
    return true;
  }

  try {
    // Prefer plugin-opener so external links never exit native macOS Fullscreen (Section 7.1)
    await invoke<void>("open_external_url", { url: parsed.href });
    return true;
  } catch {
    try {
      await invoke<void>("open_external_window", { url: parsed.href });
      return true;
    } catch (error) {
      logTerminalError({
        category: "Tauri Rust",
        message: `Failed to open external URL ${parsed.href}: ${error instanceof Error ? error.message : String(error)}`,
      });
      return false;
    }
  }
}

export async function openNewTerminalWindow(route?: string): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  return openDesktopWindowOnce("open_new_terminal_window", route);
}

export async function setCloseToTray(enabled: boolean): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("set_close_to_tray", { enabled });
  } catch {
    return enabled;
  }
}

export async function getCloseToTray(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("get_close_to_tray");
  } catch {
    return false;
  }
}

export async function saveExportedFileNative(filename: string, bytes: Uint8Array): Promise<SaveExportResult> {
  const invoke = getTauriInvoke();
  if (!invoke) return { path: null, cancelled: false };
  try {
    const raw = await invoke<SaveExportResult | string>("save_exported_file", {
      filename,
      bytes: Array.from(bytes),
    });
    if (typeof raw === "string") {
      return { path: raw, cancelled: false };
    }
    return {
      path: raw?.path ?? null,
      cancelled: Boolean(raw?.cancelled),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/cancel/i.test(msg)) {
      // User cancelled native save dialog: never log as a Tauri Rust error.
      return { path: null, cancelled: true };
    }
    logTauriInvokeError("save_exported_file", err);
    throw err;
  }
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

export async function getInstalledDesktopVersion(): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    const ver = await invoke<string>("get_app_version");
    if (typeof ver === "string" && ver.trim()) {
      return ver.trim().replace(/^v/i, "");
    }
  } catch {
    // Fallback to Tauri core app version plugin
  }
  try {
    const ver = await invoke<string>("plugin:app|version");
    if (typeof ver === "string" && ver.trim()) {
      return ver.trim().replace(/^v/i, "");
    }
  } catch {
    // Not available
  }
  return null;
}

export async function checkDesktopUpdate(): Promise<DesktopUpdateInfo | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    const res = await invoke<{ version?: string; body?: string; date?: string } | null>("plugin:updater|check");
    if (res && res.version) {
      return { version: res.version.replace(/^v/i, ""), notes: res.body ?? "", pubDate: res.date };
    }
    return null;
  } catch {
    // Silently ignore background update check failures (e.g. offline or missing release JSON)
    return null;
  }
}
