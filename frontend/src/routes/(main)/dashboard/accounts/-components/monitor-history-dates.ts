const dayMs = 86_400_000;
export const firstHistoryExportDay = "2000-01-01";

function utcDayAtOffset(date: Date, days: number) {
  return new Date(date.getTime() + days * dayMs).toISOString().slice(0, 10);
}

export function completedHistoryRange(days: 1 | 7 | 30, now = new Date()) {
  return { day: utcDayAtOffset(now, -days), through: utcDayAtOffset(now, -1) };
}

export function historyExportBounds(day: string, through: string, now = new Date()) {
  const latest = utcDayAtOffset(now, -1);
  const validStart = /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= firstHistoryExportDay && day <= latest;
  const start = validStart ? Date.parse(day) : NaN;
  const endsWithin31Days = Number.isFinite(start) ? utcDayAtOffset(new Date(start), 30) : latest;
  const maxThrough = endsWithin31Days < latest ? endsWithin31Days : latest;
  const last = through || day;
  const valid = Number.isFinite(start) && day <= last && last <= maxThrough;
  return { latest, maxThrough, valid };
}
