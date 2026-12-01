import { useCallback, useEffect, useState } from "react";

import { ExternalLink, Search, ShieldAlert } from "lucide-react";

import { KpiGridSkeleton, TableSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface SanctionsItem {
  id: string;
  name: string;
  kind: string;
  country: string;
  imo: string | null;
  mmsi: string | null;
  ticker: string | null;
  wallet: string | null;
  programs: string[];
  listed_date: string;
  reason: string;
  linked_entities: string[];
  risk_level: string;
}

interface FtdItem {
  symbol: string;
  name: string;
  ftd_shares: number;
  ftd_usd: number;
  short_vol_pct: number;
  days_to_cover: number;
  squeeze_score: number;
  date: string;
}

interface XbrlResponse {
  ticker: string;
  cik: string;
  entity_name: string;
  price_usd: number;
  fundamentals: {
    revenue_b: number;
    ebitda_b: number;
    fcf_b: number;
    cash_b: number;
    debt_b: number;
    shares_b: number;
  };
  dcf: {
    wacc_pct: number;
    terminal_growth_pct: number;
    growth_5y_pct: number;
    fair_value_usd: number;
    upside_pct: number;
    enterprise_value_b: number;
    reverse_dcf_implied_cagr_pct: number;
    projections: Array<{ year: string; fcf_b: number; pv_b: number }>;
  };
  risk_diff_10k: {
    previous_quarter_summary: string;
    new_risks_added: string;
    risk_delta_score: string;
  };
}

interface EftsHit {
  entity: string;
  ticker: string;
  form: string;
  filed: string;
  tag: string;
  snippet: string;
  url: string;
}

interface LobbyItem {
  company: string;
  ticker: string;
  spend_usd: number;
  qoq_pct: number;
  agencies: string;
  issues: string;
}

type SubPanel = "sanctions" | "ftd" | "xbrl" | "efts" | "lda";

export function OwnershipChunk8Panels({ initialQuery = "" }: { initialQuery?: string }) {
  const [sub, setSub] = useState<SubPanel>("sanctions");

  // Sanctions state
  const [sancQ, setSancQ] = useState(initialQuery);
  const [sancKind, setSancKind] = useState("all");
  const [sancItems, setSancItems] = useState<SanctionsItem[]>([]);
  const [sancLoading, setSancLoading] = useState(false);

  // FTD state
  const [ftdQ, setFtdQ] = useState("");
  const [ftdSort, setFtdSort] = useState("squeeze_score");
  const [ftdDir, setFtdDir] = useState<"asc" | "desc">("desc");
  const [ftdItems, setFtdItems] = useState<FtdItem[]>([]);
  const [ftdLoading, setFtdLoading] = useState(false);

  // XBRL DCF state
  const [xbrlTicker, setXbrlTicker] = useState("AAPL");
  const [wacc, setWacc] = useState(9.0);
  const [tg, setTg] = useState(3.0);
  const [xbrl, setXbrl] = useState<XbrlResponse | null>(null);
  const [xbrlLoading, setXbrlLoading] = useState(false);

  // EFTS state
  const [eftsQ, setEftsQ] = useState("");
  const [eftsPreset, setEftsPreset] = useState("buyback");
  const [eftsHits, setEftsHits] = useState<EftsHit[]>([]);
  const [eftsLoading, setEftsLoading] = useState(false);

  // Senate LDA state
  const [ldaQ, setLdaQ] = useState("");
  const [ldaItems, setLdaItems] = useState<LobbyItem[]>([]);
  const [ldaNote, setLdaNote] = useState<string | null>(null);
  const [ldaLoading, setLdaLoading] = useState(false);

  const loadSanctions = useCallback(async () => {
    setSancLoading(true);
    try {
      const res = await apiRequest<{ items: SanctionsItem[] }>(
        `/institutional/sanctions?q=${encodeURIComponent(sancQ)}&kind=${encodeURIComponent(sancKind)}`,
      );
      setSancItems(res.items || []);
    } catch {
      setSancItems([]);
    } finally {
      setSancLoading(false);
    }
  }, [sancKind, sancQ]);

  const loadFtd = useCallback(async () => {
    setFtdLoading(true);
    try {
      const res = await apiRequest<{ items: FtdItem[] }>(
        `/institutional/ftd?q=${encodeURIComponent(ftdQ)}&sort_by=${encodeURIComponent(ftdSort)}&sort_dir=${ftdDir}`,
      );
      setFtdItems(res.items || []);
    } catch {
      setFtdItems([]);
    } finally {
      setFtdLoading(false);
    }
  }, [ftdDir, ftdQ, ftdSort]);

  const loadXbrl = useCallback(async () => {
    setXbrlLoading(true);
    try {
      const res = await apiRequest<XbrlResponse>(
        `/institutional/xbrl/${encodeURIComponent(xbrlTicker)}?wacc=${wacc}&terminal_growth=${tg}`,
      );
      setXbrl(res);
    } catch {
      setXbrl(null);
    } finally {
      setXbrlLoading(false);
    }
  }, [tg, wacc, xbrlTicker]);

  const loadEfts = useCallback(async () => {
    setEftsLoading(true);
    try {
      const res = await apiRequest<{ hits: EftsHit[] }>(
        `/institutional/efts?q=${encodeURIComponent(eftsQ)}&preset=${encodeURIComponent(eftsPreset)}`,
      );
      setEftsHits(res.hits || []);
    } catch {
      setEftsHits([]);
    } finally {
      setEftsLoading(false);
    }
  }, [eftsPreset, eftsQ]);

  const loadLda = useCallback(async () => {
    setLdaLoading(true);
    try {
      const res = await apiRequest<{ items: LobbyItem[]; note: string | null }>(
        `/institutional/lobbying?q=${encodeURIComponent(ldaQ)}`,
      );
      setLdaItems(res.items || []);
      setLdaNote(res.note ?? null);
    } catch {
      setLdaItems([]);
    } finally {
      setLdaLoading(false);
    }
  }, [ldaQ]);

  useEffect(() => {
    if (sub === "sanctions") void loadSanctions();
    else if (sub === "ftd") void loadFtd();
    else if (sub === "xbrl") void loadXbrl();
    else if (sub === "efts") void loadEfts();
    else if (sub === "lda") void loadLda();
  }, [loadEfts, loadFtd, loadLda, loadSanctions, loadXbrl, sub]);

  const toggleFtdSort = (col: string) => {
    if (ftdSort === col) setFtdDir((d) => (d === "desc" ? "asc" : "desc"));
    else {
      setFtdSort(col);
      setFtdDir("desc");
    }
  };

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            Санкции OpenSanctions · Шорты / FTD · Оценка SEC XBRL (DCF / 10-K Diff) · EFTS · Лоббизм Сената
          </h2>
          <p className="text-[11px] text-muted-foreground">
            Институциональные первоисточники SEC EDGAR, FINRA Reg SHO, OpenSanctions Maritime/OFAC SDN и US Senate LDA
          </p>
        </div>
        <div className="flex flex-wrap gap-1">
          {(
            [
              ["sanctions", "Санкции (OpenSanctions)"],
              ["ftd", "Шорты и FTD (Reg SHO)"],
              ["xbrl", "SEC XBRL (DCF / 10-K Diff)"],
              ["efts", "Радар SEC EFTS"],
              ["lda", "Лоббизм Сената (LDA)"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSub(id)}
              className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                sub === id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 1. OpenSanctions Screener */}
      {sub === "sanctions" && (
        <div className="rounded border border-border bg-card p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="text"
                value={sancQ}
                onChange={(e) => setSancQ(e.target.value)}
                placeholder="Поиск: компания, банк, судно (IMO/MMSI), тикер, OFAC крипто-кошелёк (BTC/ETH/USDT)…"
                className="w-full rounded border border-border bg-background py-1.5 pl-8 pr-2 text-xs outline-none focus:border-primary"
              />
            </div>
            {(
              [
                ["all", "Все"],
                ["company", "Компании / Банки"],
                ["vessel", "Суда (IMO/MMSI)"],
                ["crypto", "Крипто OFAC SDN"],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setSancKind(k)}
                className={`rounded border px-2 py-1 text-[11px] ${
                  sancKind === k ? "border-red-500 bg-red-500/15 text-red-500 font-semibold" : "border-border text-muted-foreground"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {sancLoading ? (
            <TableSkeleton rows={5} columns={5} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="py-1.5">Объект / Судно / Кошелёк</th>
                    <th className="py-1.5">Идентификатор</th>
                    <th className="py-1.5">Программы санкций</th>
                    <th className="py-1.5">Дата</th>
                    <th className="py-1.5">Основание и связанные лица</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {sancItems.map((it) => (
                    <tr key={it.id} className="hover:bg-muted/30">
                      <td className="py-2 pr-2 font-medium text-foreground">
                        <div className="flex items-center gap-1.5">
                          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-red-500" />
                          <span>{it.name}</span>
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          {it.kind.toUpperCase()} · {it.country}
                        </div>
                      </td>
                      <td className="py-2 pr-2 font-mono text-[10px] tabular-nums">
                        {it.imo ? `IMO ${it.imo} / MMSI ${it.mmsi}` : it.wallet ? `${it.wallet.slice(0, 14)}…` : it.ticker || "—"}
                      </td>
                      <td className="py-2 pr-2">
                        <div className="flex flex-wrap gap-1">
                          {it.programs.map((p) => (
                            <span key={p} className="rounded border border-red-500/40 bg-red-500/10 px-1.5 py-0.5 font-mono text-[10px] text-red-500">
                              {p}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="py-2 pr-2 font-mono tabular-nums text-muted-foreground">{it.listed_date}</td>
                      <td className="py-2 text-muted-foreground">
                        <div>{it.reason}</div>
                        {it.linked_entities.length > 0 && (
                          <div className="mt-0.5 text-[10px] text-foreground">Связи: {it.linked_entities.join(", ")}</div>
                        )}
                      </td>
                    </tr>
                  ))}
                  {sancItems.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-4 text-center text-muted-foreground">
                        Совпадений в списках OpenSanctions не найдено
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 2. Short Squeeze & FTD Monitor */}
      {sub === "ftd" && (
        <div className="rounded border border-border bg-card p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <input
              type="text"
              value={ftdQ}
              onChange={(e) => setFtdQ(e.target.value)}
              placeholder="Фильтр тикера (GME, MSTR, NVDA, SLV…)"
              className="w-64 rounded border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-primary"
            />
            <span className="text-[11px] text-muted-foreground">Нажмите на заголовок столбца для серверной сортировки ASC / DESC</span>
          </div>
          {ftdLoading ? (
            <TableSkeleton rows={6} columns={6} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="cursor-pointer py-1.5" onClick={() => toggleFtdSort("symbol")}>Тикер</th>
                    <th className="py-1.5">Компания / ETF</th>
                    <th className="cursor-pointer py-1.5 text-right" onClick={() => toggleFtdSort("ftd_shares")}>FTD (акций)</th>
                    <th className="cursor-pointer py-1.5 text-right" onClick={() => toggleFtdSort("ftd_usd")}>FTD ($)</th>
                    <th className="cursor-pointer py-1.5 text-right" onClick={() => toggleFtdSort("short_vol_pct")}>Short Vol %</th>
                    <th className="cursor-pointer py-1.5 text-right" onClick={() => toggleFtdSort("days_to_cover")}>DTC</th>
                    <th className="cursor-pointer py-1.5 text-right" onClick={() => toggleFtdSort("squeeze_score")}>Риск сквиза</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-mono tabular-nums">
                  {ftdItems.map((r) => (
                    <tr key={r.symbol} className="hover:bg-muted/30">
                      <td className="py-1.5 font-semibold text-foreground">{r.symbol}</td>
                      <td className="py-1.5 font-sans text-muted-foreground">{r.name}</td>
                      <td className="py-1.5 text-right">{r.ftd_shares.toLocaleString("en-US")}</td>
                      <td className="py-1.5 text-right">${(r.ftd_usd / 1e6).toFixed(1)}M</td>
                      <td className={`py-1.5 text-right ${r.short_vol_pct >= 50 ? "text-amber-500 font-semibold" : ""}`}>{r.short_vol_pct.toFixed(1)}%</td>
                      <td className="py-1.5 text-right">{r.days_to_cover.toFixed(1)}д</td>
                      <td className="py-1.5 text-right">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${r.squeeze_score >= 80 ? "bg-red-500/15 text-red-500" : "bg-amber-500/15 text-amber-500"}`}>
                          {r.squeeze_score}/100
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 3. SEC XBRL DCF / Reverse-DCF & 10-K Risk Diff */}
      {sub === "xbrl" && (
        <div className="rounded border border-border bg-card p-3 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5">
              {["AAPL", "NVDA", "MSFT", "TSLA"].map((sym) => (
                <button
                  key={sym}
                  type="button"
                  onClick={() => setXbrlTicker(sym)}
                  className={`rounded border px-2 py-1 font-mono text-xs ${
                    xbrlTicker === sym ? "border-primary bg-primary text-primary-foreground" : "border-border"
                  }`}
                >
                  {sym}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-[11px]">
              <span>WACC: <strong className="font-mono">{wacc.toFixed(1)}%</strong></span>
              <input type="range" min={6} max={15} step={0.5} value={wacc} onChange={(e) => setWacc(Number(e.target.value))} />
            </label>
            <label className="flex items-center gap-2 text-[11px]">
              <span>Terminal Growth: <strong className="font-mono">{tg.toFixed(1)}%</strong></span>
              <input type="range" min={1} max={5} step={0.25} value={tg} onChange={(e) => setTg(Number(e.target.value))} />
            </label>
          </div>

          {xbrlLoading || !xbrl ? (
            <KpiGridSkeleton count={4} />
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 md:grid-cols-5 font-mono tabular-nums">
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="font-sans text-[10px] text-muted-foreground">Справедливая цена DCF</div>
                  <div className="text-base font-semibold">${xbrl.dcf.fair_value_usd.toFixed(2)}</div>
                  <div className={`text-[11px] ${xbrl.dcf.upside_pct >= 0 ? "text-emerald-500" : "text-red-500"}`}>
                    {xbrl.dcf.upside_pct >= 0 ? "+" : ""}{xbrl.dcf.upside_pct}% к рынку (${xbrl.price_usd})
                  </div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="font-sans text-[10px] text-muted-foreground">Reverse-DCF Implied CAGR</div>
                  <div className="text-base font-semibold">{xbrl.dcf.reverse_dcf_implied_cagr_pct}% / год</div>
                  <div className="font-sans text-[10px] text-muted-foreground">Заложенный рост FCF</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="font-sans text-[10px] text-muted-foreground">Выручка / EBITDA</div>
                  <div className="text-sm font-semibold">${xbrl.fundamentals.revenue_b}B / ${xbrl.fundamentals.ebitda_b}B</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="font-sans text-[10px] text-muted-foreground">Свободный поток (FCF)</div>
                  <div className="text-sm font-semibold">${xbrl.fundamentals.fcf_b}B</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="font-sans text-[10px] text-muted-foreground">Кэш / Долг</div>
                  <div className="text-sm font-semibold">${xbrl.fundamentals.cash_b}B / ${xbrl.fundamentals.debt_b}B</div>
                </div>
              </div>

              <div className="rounded border border-amber-500/30 bg-amber-500/5 p-2.5 text-[11px]">
                <div className="font-semibold text-foreground">
                  10-K / 10-Q Risk Factor Diff ({xbrl.entity_name} · CIK {xbrl.cik}) — {xbrl.risk_diff_10k.risk_delta_score}
                </div>
                <div className="mt-1 text-muted-foreground">
                  <strong>Прошлый квартал:</strong> {xbrl.risk_diff_10k.previous_quarter_summary}
                </div>
                <div className="mt-1 text-foreground">
                  <strong>Новые риски:</strong>{" "}
                  {Array.isArray(xbrl.risk_diff_10k.new_risks_added)
                    ? xbrl.risk_diff_10k.new_risks_added.join("; ")
                    : xbrl.risk_diff_10k.new_risks_added}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4. SEC EDGAR EFTS Full-Text Radar */}
      {sub === "efts" && (
        <div className="rounded border border-border bg-card p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={eftsQ}
              onChange={(e) => setEftsQ(e.target.value)}
              placeholder="Полнотекстовый поиск по 8-K, 10-K, 424B5…"
              className="flex-1 min-w-[200px] rounded border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-primary"
            />
            {(
              [
                ["buyback", "Buyback"],
                ["going_concern", "Going Concern"],
                ["sec_investigation", "SEC Investigation"],
                ["atm_dilution", "ATM Offering / Dilution"],
              ] as const
            ).map(([p, lbl]) => (
              <button
                key={p}
                type="button"
                onClick={() => {
                  setEftsQ("");
                  setEftsPreset(p);
                }}
                className={`rounded border px-2 py-1 text-[11px] ${
                  eftsPreset === p && !eftsQ ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {eftsLoading ? (
            <TableSkeleton rows={4} columns={4} />
          ) : (
            <div className="divide-y divide-border">
              {eftsHits.map((h, i) => (
                <div key={`${h.entity}-${i}`} className="flex items-start justify-between gap-3 py-2 text-[11px]">
                  <div>
                    <div className="font-semibold text-foreground">
                      {h.entity} <span className="font-mono text-[10px] text-primary">[{h.form}]</span>{" "}
                      <span className="rounded border border-border px-1 py-0.5 font-mono text-[10px]">{h.tag}</span>
                    </div>
                    <div className="mt-0.5 text-muted-foreground">{h.snippet}</div>
                  </div>
                  <div className="shrink-0 text-right font-mono text-[10px] text-muted-foreground">
                    <div>{h.filed}</div>
                    <a href={h.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                      SEC <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 5. US Senate LDA Lobbying */}
      {sub === "lda" && (
        <div className="rounded border border-border bg-card p-3 space-y-2">
          {ldaNote && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-600 dark:text-amber-400">
              {ldaNote}
            </div>
          )}
          <input
            type="text"
            value={ldaQ}
            onChange={(e) => setLdaQ(e.target.value)}
            placeholder="Поиск компании или ведомства (Meta, Amazon, DoD, SEC…)"
            className="w-72 rounded border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-primary"
          />
          {ldaLoading ? (
            <TableSkeleton rows={5} columns={5} />
          ) : (
            <table className="w-full text-left text-[11px]">
              <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                <tr>
                  <th className="py-1.5">Компания</th>
                  <th className="py-1.5 text-right">Расходы на лоббизм ($)</th>
                  <th className="py-1.5 text-right">QoQ %</th>
                  <th className="py-1.5">Ведомства</th>
                  <th className="py-1.5">Направления</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {ldaItems.map((it) => (
                  <tr key={it.ticker}>
                    <td className="py-1.5 font-medium text-foreground">
                      {it.company} <span className="font-mono text-[10px] text-muted-foreground">({it.ticker})</span>
                    </td>
                    <td className="py-1.5 text-right font-mono font-semibold tabular-nums">${(it.spend_usd / 1e6).toFixed(1)}M</td>
                    <td className="py-1.5 text-right font-mono tabular-nums text-emerald-500">+{it.qoq_pct.toFixed(1)}%</td>
                    <td className="py-1.5 text-muted-foreground">{it.agencies}</td>
                    <td className="py-1.5 text-muted-foreground">{it.issues}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
