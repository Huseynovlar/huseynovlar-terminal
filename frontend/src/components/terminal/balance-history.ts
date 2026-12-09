export interface BalanceStep {
  time_msc: number;
  segment?: string | null;
  balance_before: string | null;
  balance_after: string | null;
}
/** Exact integer coordinates first. Convert only bounded SVG pixels to Number. */
function scaled(value: string) {
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  return (value.startsWith("-") ? -1n : 1n) * BigInt(whole + fraction.padEnd(12, "0"));
}
export function balanceStepPath(rows: BalanceStep[]): string {
  const sorted = [...rows].sort((a, b) => a.time_msc - b.time_msc);
  const points = sorted.flatMap(r => r.balance_before === null || r.balance_after === null
    ? [] : [scaled(r.balance_before), scaled(r.balance_after)]);
  if (!points.length) return "";
  const min = points.reduce((a,b) => a < b ? a : b);
  const max = points.reduce((a,b) => a > b ? a : b);
  const first = sorted[0].time_msc;
  const span = Math.max(1, sorted[sorted.length - 1].time_msc - first);
  const y = (v: bigint) => max === min ? 40 : 78 - Number((v - min) * 76n / (max - min));
  let previous: bigint | null = null;
  let path = "";
  let segment: string | null | undefined;
  for (const row of sorted) {
    if (row.balance_before === null || row.balance_after === null) { previous = null; continue; }
    const x = Math.round((row.time_msc - first) * 600 / span);
    const before = scaled(row.balance_before);
    const after = scaled(row.balance_after);
    path += previous === before && row.segment === segment ? ` H${x}` : ` M${x},${y(before)}`;
    path += ` V${y(after)}`;
    previous = after;
    segment = row.segment;
  }
  return path.trim();
}
