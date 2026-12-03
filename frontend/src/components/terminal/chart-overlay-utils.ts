export function executionIndex(bars: readonly { timestamp: number }[], time: number, period: number): number {
  if (!bars.length) return 0;
  let lo = 0,
    hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid]!.timestamp <= time) lo = mid + 1;
    else hi = mid;
  }
  const index = Math.max(0, lo - 1),
    start = bars[index]!.timestamp;
  return index + (time - start) / Math.max(1, bars[index + 1] ? bars[index + 1]!.timestamp - start : period);
}
export function separateLabels(values: number[], gap = 20): number[] {
  const result = [...values];
  let previous = -Infinity;
  for (const { y, i } of values.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)) {
    result[i] = Math.max(y, previous + gap);
    previous = result[i]!;
  }
  return result;
}
