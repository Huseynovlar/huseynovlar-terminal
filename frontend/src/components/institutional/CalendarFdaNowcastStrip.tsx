import { useEffect, useState } from "react";

import { apiRequest } from "@/framework/api-client";

interface FdaEvent {
  id: string;
  date: string;
  kind: string;
  company: string;
  ticker: string;
  product: string;
  status: string;
  impact: string;
}

interface SnapshotMini {
  cleveland_fed: {
    cpi_yoy_pct: number;
    core_cpi_yoy_pct: number;
    pce_yoy_pct: number;
    core_pce_yoy_pct: number;
  };
}

export function CalendarFdaNowcastStrip() {
  const [fda, setFda] = useState<FdaEvent[]>([]);
  const [snap, setSnap] = useState<SnapshotMini | null>(null);

  useEffect(() => {
    let alive = true;
    void apiRequest<{ events: FdaEvent[] }>("/institutional/fda")
      .then((res) => {
        if (alive) setFda(res.events || []);
      })
      .catch(() => {});
    void apiRequest<SnapshotMini>("/institutional/ai-snapshot")
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  if (!snap && fda.length === 0) return null;

  return (
    <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-12">
      {snap && (
        <div className="rounded border border-border bg-card p-3 lg:col-span-5">
          <div className="mb-1.5 text-xs font-semibold text-foreground">
            Cleveland Fed Inflation Nowcasting (до официального релиза CPI / PCE)
          </div>
          <div className="grid grid-cols-4 gap-2 font-mono text-[11px] tabular-nums">
            <div className="rounded border border-border bg-muted/30 p-2">
              <div className="text-[10px] text-muted-foreground">CPI YoY</div>
              <div className="font-semibold">{snap.cleveland_fed.cpi_yoy_pct.toFixed(2)}%</div>
            </div>
            <div className="rounded border border-border bg-muted/30 p-2">
              <div className="text-[10px] text-muted-foreground">Core CPI</div>
              <div className="font-semibold">{snap.cleveland_fed.core_cpi_yoy_pct.toFixed(2)}%</div>
            </div>
            <div className="rounded border border-border bg-muted/30 p-2">
              <div className="text-[10px] text-muted-foreground">PCE YoY</div>
              <div className="font-semibold">{snap.cleveland_fed.pce_yoy_pct.toFixed(2)}%</div>
            </div>
            <div className="rounded border border-border bg-muted/30 p-2">
              <div className="text-[10px] text-muted-foreground">Core PCE</div>
              <div className="font-semibold">{snap.cleveland_fed.core_pce_yoy_pct.toFixed(2)}%</div>
            </div>
          </div>
        </div>
      )}

      {fda.length > 0 && (
        <div className="rounded border border-border bg-card p-3 lg:col-span-7">
          <div className="mb-1.5 flex items-center justify-between text-xs font-semibold text-foreground">
            <span>openFDA: Одобрения и отзывы препаратов (Биотех / Фарма США)</span>
            <span className="font-mono text-[10px] text-muted-foreground">{fda.length} событий</span>
          </div>
          <div className="max-h-36 overflow-y-auto divide-y divide-border text-[11px]">
            {fda.map((ev) => (
              <div key={ev.id} className="flex items-center justify-between gap-2 py-1.5">
                <div className="min-w-0">
                  <span className="font-mono text-[10px] text-muted-foreground">{ev.date}</span>{" "}
                  <strong className="text-foreground">{ev.company}</strong>{" "}
                  <span className="rounded border border-border px-1 py-0.5 font-mono text-[9.5px]">{ev.kind}</span>
                  <div className="truncate text-[10px] text-muted-foreground">{ev.product}</div>
                </div>
                <span className="shrink-0 font-mono text-[10px] text-primary">{ev.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
