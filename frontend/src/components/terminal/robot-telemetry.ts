export function telemetryFields(state: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...state, ...(state.telemetry && typeof state.telemetry === "object" ? state.telemetry : {}) };
}

export function telemetryAge(state: Record<string, unknown> | undefined, now: number): number {
  const stamp = state?.updated_at_msc ? Number(state.updated_at_msc) : Date.parse(String(state?.updated_at_utc ?? ""));
  return Number.isFinite(stamp) && stamp > 0 ? Math.max(0, (now - stamp) / 1000) : Infinity;
}

export function freshnessLabel(age: number): string {
  if (!Number.isFinite(age)) return "Телеметрия отсутствует";
  const elapsed =
    age < 60 ? `${Math.floor(age)}с` : age < 3600 ? `${Math.floor(age / 60)} мин` : `${Math.floor(age / 3600)}ч`;
  return `${age > 60 ? "Устарело" : "LIVE"} · ${elapsed} назад`;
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
