/**
 * Pure Data Freshness & Provenance Logic (MD §16).
 * Kept JSX-free in `.ts` so Node unit tests and browser/Tauri runtime share identical logic.
 */

export type DataFreshnessState =
  | "LIVE"
  | "DELAYED"
  | "SNAPSHOT"
  | "LATEST_RELEASE"
  | "HISTORICAL"
  | "DERIVED"
  | "ESTIMATED"
  | "STALE"
  | "UNAVAILABLE"
  | "MARKET_CLOSED"
  | "NO_DATA";

export const DEFAULT_LIVE_FRESHNESS_MS = 30_000;

export interface LiveFreshnessInput {
  /** Whether the underlying live transport (WSS / bridge) is currently connected. */
  connected: boolean;
  /** Timestamp (epoch ms) of the last fresh tick/bar/heartbeat received, or null if none received. */
  lastUpdatedAt: number | null | undefined;
  /** Maximum age in ms before data is considered stale (default 30s). */
  maxAgeMs?: number;
  /** Reference current time in epoch ms (injectable for deterministic tests). */
  nowMs?: number;
}

/**
 * Determines whether a stream is truly LIVE (MD §16):
 * Requires BOTH an active connection AND a recent data timestamp within `maxAgeMs`.
 * Never returns true solely because `livePrice !== null` or a WebSocket is open with stale data.
 */
export function isLiveDataFresh({
  connected,
  lastUpdatedAt,
  maxAgeMs = DEFAULT_LIVE_FRESHNESS_MS,
  nowMs = Date.now(),
}: LiveFreshnessInput): boolean {
  if (!connected || lastUpdatedAt == null || !Number.isFinite(lastUpdatedAt)) {
    return false;
  }
  const ageMs = nowMs - lastUpdatedAt;
  return ageMs >= -5_000 && ageMs <= maxAgeMs;
}

/**
 * Resolves the honest MD §16 freshness state for a price/metric stream:
 * - LIVE: connected AND fresh data within maxAgeMs AND hasValue
 * - STALE: hasValue AND (previously received live data that aged out OR transport disconnected)
 * - SNAPSHOT: hasValue from initial/REST snapshot with no live stream timestamp yet
 * - UNAVAILABLE: no value and disconnected
 * - NO_DATA: no value while connected
 */
export function resolveLiveFreshnessState({
  connected,
  hasValue,
  lastUpdatedAt,
  maxAgeMs = DEFAULT_LIVE_FRESHNESS_MS,
  nowMs = Date.now(),
}: LiveFreshnessInput & { hasValue: boolean }): DataFreshnessState {
  if (!hasValue) {
    return connected ? "NO_DATA" : "UNAVAILABLE";
  }
  if (isLiveDataFresh({ connected, lastUpdatedAt, maxAgeMs, nowMs })) {
    return "LIVE";
  }
  if (lastUpdatedAt != null && Number.isFinite(lastUpdatedAt)) {
    return "STALE";
  }
  return connected ? "SNAPSHOT" : "STALE";
}
