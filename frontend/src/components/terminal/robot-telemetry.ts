const INVALID_VERSION_VALUES = new Set(["", "auto", "vauto", "unknown", "none", "null", "-", "—"]);
const INVALID_TF_VALUES = new Set(["", "unknown", "none", "null", "period_current", "-", "—"]);

export function telemetryFields(state: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...state, ...(state.telemetry && typeof state.telemetry === "object" ? state.telemetry : {}) };
}

function parseStampMs(raw: unknown, isMsc = false): number | null {
  if (raw === null || raw === undefined || raw === "" || raw === 0) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return isMsc || raw >= 10_000_000_000 ? raw : raw * 1000;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return null;
    return isMsc || n >= 10_000_000_000 ? n : n * 1000;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Compute EA snapshot age in seconds using the EA's own internal generation timestamp
 * (ea_timestamp / file_mtime / telemetry.updated_at / bar_time), never bridge arrival time.
 */
export function telemetryAge(state: Record<string, unknown> | undefined, now: number): number {
  if (!state || typeof state !== "object") return Infinity;
  const tel = state.telemetry && typeof state.telemetry === "object" ? (state.telemetry as Record<string, unknown>) : {};
  const zones =
    (state.zones && typeof state.zones === "object" ? (state.zones as Record<string, unknown>) : null) ??
    (tel.zones && typeof tel.zones === "object" ? (tel.zones as Record<string, unknown>) : null) ??
    {};

  const candidates: Array<[unknown, boolean]> = [
    [state.ea_timestamp_msc, true],
    [state.ea_timestamp_utc, false],
    [tel.ea_timestamp_msc, true],
    [tel.ea_timestamp, false],
    [tel.file_mtime, false],
    [tel.updated_at_msc, true],
    [tel.updated_at_utc, false],
    [state.ea_timestamp, false],
    [state.file_mtime, false],
    [zones.bar_time, false],
    [tel.bar_time, false],
    [state.bar_time, false],
    [state.updated_at_msc, true],
    [state.updated_at_utc, false],
  ];

  for (const [raw, isMsc] of candidates) {
    const stamp = parseStampMs(raw, isMsc);
    if (stamp !== null) {
      return Math.max(0, (now - stamp) / 1000);
    }
  }
  return Infinity;
}

export function isStaleEaAge(age: number): boolean {
  return !Number.isFinite(age) || age > 120;
}

export function freshnessLabel(age: number): string {
  if (!Number.isFinite(age)) return "STALE (EA)";
  const elapsed =
    age < 60
      ? `${Math.floor(age)}с`
      : age < 3600
        ? `${Math.floor(age / 60)} мин`
        : age < 86400
          ? `${Math.floor(age / 3600)}ч`
          : `${Math.floor(age / 86400)}д`;
  return age > 120 ? `STALE (EA) · ${elapsed} назад` : `LIVE · ${elapsed} назад`;
}

/**
 * Return clean version string like "v8.10", or "" if empty/null/"auto"/"vauto"/"unknown".
 */
export function formatCleanVersion(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const trimmed = String(raw).trim();
  const lower = trimmed.toLowerCase();
  if (INVALID_VERSION_VALUES.has(lower)) return "";
  const stripped = trimmed.replace(/^v+/i, "").trim();
  if (!stripped || INVALID_VERSION_VALUES.has(stripped.toLowerCase())) return "";
  return `v${stripped}`;
}

/**
 * Return clean timeframe like "M5", or "" if empty/null/"PERIOD_CURRENT"/"—".
 */
export function formatCleanTimeframe(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const trimmed = String(raw).trim();
  if (INVALID_TF_VALUES.has(trimmed.toLowerCase())) return "";
  return trimmed.toUpperCase();
}

export function extractTelemetryNum(state: Record<string, unknown> | undefined, key: string): number | null {
  if (!state) return null;
  const nested =
    state.telemetry && typeof state.telemetry === "object" ? (state.telemetry as Record<string, unknown>) : {};
  const val = nested[key] ?? state[key];
  if (val == null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}
