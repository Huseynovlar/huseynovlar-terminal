import { useEffect, useState } from "react";

import { useNavigate } from "@tanstack/react-router";

import { apiRequest } from "@/framework/api-client";

interface AiSnapshotPayload {
  macro_regime: {
    quadrant: string;
    quadrant_ru: string;
    hy_oas_pct: number;
    stlfsi4: number;
    sahm_rule: number;
  };
  cleveland_fed: {
    cpi_yoy_pct: number;
    core_cpi_yoy_pct: number;
    pce_yoy_pct: number;
    core_pce_yoy_pct: number;
  };
  gdpnow_pct: number;
  fedwatch_next: {
    meeting: string;
    cut_25_pct: number;
    hold_pct: number;
  };
  cboe: {
    vix: number;
    vix3m: number;
    vvix: number;
    gvz: number;
    ovx: number;
    ratio: number;
    term_structure: string;
  };
  comex: {
    gold_registered_moz: number;
    gold_delta_koz: number;
    silver_registered_moz: number;
  };
  portwatch_disruptions: Array<{ chokepoint: string; severity: string; impact: string }>;
  active_storms: number;
  high_risk_weather_hubs: string[];
}

export function DashboardOpenApisStrip() {
  const navigate = useNavigate();
  const [snap, setSnap] = useState<AiSnapshotPayload | null>(null);

  useEffect(() => {
    let alive = true;
    void apiRequest<AiSnapshotPayload>("/institutional/ai-snapshot")
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  if (!snap) return null;

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
      <button
        type="button"
        onClick={() => void navigate({ to: "/macro" })}
        className="rounded border border-border bg-card p-2.5 text-left transition-colors hover:border-primary"
      >
        <div className="text-[10px] uppercase text-muted-foreground">Макро-режим (FRED)</div>
        <div className="mt-0.5 text-xs font-semibold text-primary">{snap.macro_regime.quadrant}</div>
        <div className="mt-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          HY OAS {snap.macro_regime.hy_oas_pct}% · Sahm {snap.macro_regime.sahm_rule}
        </div>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/macro" })}
        className="rounded border border-border bg-card p-2.5 text-left transition-colors hover:border-primary"
      >
        <div className="text-[10px] uppercase text-muted-foreground">FedWatch + GDPNow</div>
        <div className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
          GDPNow +{snap.gdpnow_pct}% · Пауза {snap.fedwatch_next.hold_pct}%
        </div>
        <div className="mt-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          {snap.fedwatch_next.meeting} (−25 bps: {snap.fedwatch_next.cut_25_pct}%)
        </div>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/calendars" })}
        className="rounded border border-border bg-card p-2.5 text-left transition-colors hover:border-primary"
      >
        <div className="text-[10px] uppercase text-muted-foreground">Cleveland Fed Nowcast</div>
        <div className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
          CPI {snap.cleveland_fed.cpi_yoy_pct}% · Core {snap.cleveland_fed.core_cpi_yoy_pct}%
        </div>
        <div className="mt-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          PCE {snap.cleveland_fed.pce_yoy_pct}% · Core PCE {snap.cleveland_fed.core_pce_yoy_pct}%
        </div>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/macro" })}
        className="rounded border border-border bg-card p-2.5 text-left transition-colors hover:border-primary"
      >
        <div className="text-[10px] uppercase text-muted-foreground">Cboe VIX + COMEX</div>
        <div className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
          VIX {snap.cboe.vix} / 3M {snap.cboe.vix3m} ({snap.cboe.ratio})
        </div>
        <div className="mt-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          Au Reg {snap.comex.gold_registered_moz}M oz · GVZ {snap.cboe.gvz} · OVX {snap.cboe.ovx}
        </div>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/bmap" })}
        className="rounded border border-border bg-card p-2.5 text-left transition-colors hover:border-primary"
      >
        <div className="text-[10px] uppercase text-muted-foreground">Проливы и Штормы (BMAP)</div>
        <div className="mt-0.5 truncate text-xs font-semibold text-amber-500">
          {snap.portwatch_disruptions[0]?.chokepoint ?? "Штатный транзит"}
        </div>
        <div className="mt-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          Штормы NHC: {snap.active_storms} · Хабы риска: {snap.high_risk_weather_hubs.length}
        </div>
      </button>
    </div>
  );
}
