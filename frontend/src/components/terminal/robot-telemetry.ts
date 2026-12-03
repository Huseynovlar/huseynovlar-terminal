export function telemetryFields(state: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...state, ...(state.telemetry && typeof state.telemetry === "object" ? state.telemetry : {}) };
}

function parseEaTime(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const numeric = Number(value);
  const ms = Number.isFinite(numeric) ? (numeric >= 1e12 ? numeric : numeric * 1000) : Date.parse(String(value));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function telemetryTimestamp(state: Record<string, unknown> | undefined): number | null {
  if (!state) return null;
  const nested = state.telemetry && typeof state.telemetry === "object"
    ? state.telemetry as Record<string, unknown> : {};
  const keys = ["ea_timestamp", "ea_timestamp_msc", "timestamp", "updated_at", "mtime", "file_mtime",
    "updated_at_msc", "updated_at_utc", "ts_msc", "bar_time"];
  if ("ea_timestamp" in state) return parseEaTime(state.ea_timestamp);
  for (const key of keys) {
    const stamp = parseEaTime(nested[key]);
    if (stamp !== null) return stamp;
  }
  if (state.source === "chart_discovery" || state.discovery_source === "sibling_chart") return null;
  for (const key of keys) {
    const stamp = parseEaTime(state[key]);
    if (stamp !== null) return stamp;
  }
  for (const source of [nested, state]) {
    const zones = source.zones;
    if (zones && typeof zones === "object") {
      const stamp = parseEaTime((zones as Record<string, unknown>).bar_time);
      if (stamp !== null) return stamp;
    }
  }
  return null;
}

export function telemetryAge(state: Record<string, unknown> | undefined, now: number): number {
  const stamp = telemetryTimestamp(state);
  return stamp !== null && stamp <= now + 60_000 ? Math.max(0, (now - stamp) / 1000) : Infinity;
}

export function robotVersionLabel(value: unknown): string {
  const version = String(value ?? "").trim().replace(/^v/i, "");
  return /^(?:auto|unknown|null|none|—|-)$/i.test(version) || !version ? "" : `v${version}`;
}

export function robotSymbolLabel(symbol: unknown, timeframe: unknown): string {
  const tf = String(timeframe ?? "").trim();
  return [String(symbol ?? "").trim(), /^(?:—|-|PERIOD_CURRENT|null|unknown)$/i.test(tf) ? "" : tf]
    .filter(Boolean).join(" ");
}

export function zonePriceInRange(value: number, reference: number): boolean {
  return Number.isFinite(value) && value > 0 && Number.isFinite(reference) && reference > 0
    && Math.abs(value - reference) <= reference * 0.05;
}

export function freshnessLabel(age: number): string {
  if (!Number.isFinite(age)) return "Телеметрия отсутствует";
  const elapsed =
    age < 60 ? `${Math.floor(age)}с` : age < 3600 ? `${Math.floor(age / 60)} мин` : `${Math.floor(age / 3600)}ч`;
  return `${age > 120 ? "STALE (EA)" : "LIVE"} · ${elapsed} назад`;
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
