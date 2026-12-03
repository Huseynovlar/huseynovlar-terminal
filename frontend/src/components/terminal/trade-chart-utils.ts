/** Snap an MT5 execution (milliseconds since Unix epoch) to its UTC candle. */
export function tradeBarTimestamp(timeMsc: number, timeframe: string): number {
  const period: Record<string, number> = {
    M1: 60_000, M5: 300_000, M15: 900_000, M30: 1_800_000,
    H1: 3_600_000, H4: 14_400_000, D1: 86_400_000, W1: 604_800_000,
  };
  const size = period[timeframe] ?? period.M5;
  return Math.floor(timeMsc / size) * size;
}
