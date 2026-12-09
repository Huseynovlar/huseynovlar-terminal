// Both the recovery endpoint and live account updates carry a full per-account projection.
export class FinancialCursors {
  private revisions = new Map<string, number>();

  accept(account: string, cursor: number): "apply" | "gap" | "ignore" {
    const previous = this.revisions.get(account) ?? 0;
    if (!account || !Number.isSafeInteger(cursor) || cursor <= previous) return "ignore";
    this.revisions.set(account, cursor);
    return cursor === previous + 1 ? "apply" : "gap";
  }
}
