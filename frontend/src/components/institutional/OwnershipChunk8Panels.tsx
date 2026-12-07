import { useCallback, useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { ExternalLink, Search, ShieldAlert, X } from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  KpiGridSkeleton,
  TableSkeleton,
} from "@/components/core";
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

export type OwnershipChunk8Tab = "sanctions" | "ftd" | "xbrl_efts" | "lda";

interface DossierView {
  title: string;
  subtitle: string;
  ticker?: string | null;
  rows: Array<{ label: string; value: string }>;
  note?: string;
  externalUrl?: string;
}

export function OwnershipChunk8Panels({
  initialQuery = "",
  controlledTab,
}: {
  initialQuery?: string;
  controlledTab?: OwnershipChunk8Tab;
}) {
  const navigate = useNavigate();
  const [internalTab, setInternalTab] = useState<OwnershipChunk8Tab>("sanctions");
  const sub = controlledTab ?? internalTab;

  const [dossier, setDossier] = useState<DossierView | null>(null);

  // Sanctions state
  const [sancQ, setSancQ] = useState(initialQuery);
  const [sancKind, setSancKind] = useState("all");
  const [sancItems, setSancItems] = useState<SanctionsItem[]>([]);
  const [sancLoading, setSancLoading] = useState(false);

  // FTD state
  const [ftdQ, setFtdQ] = useState("");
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

  useEffect(() => {
    setDossier(null);
  }, [sub]);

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
        `/institutional/ftd?q=${encodeURIComponent(ftdQ)}&sort_by=squeeze_score&sort_dir=desc`,
      );
      setFtdItems(res.items || []);
    } catch {
      setFtdItems([]);
    } finally {
      setFtdLoading(false);
    }
  }, [ftdQ]);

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
    else if (sub === "xbrl_efts") {
      void loadXbrl();
      void loadEfts();
    } else if (sub === "lda") void loadLda();
  }, [loadEfts, loadFtd, loadLda, loadSanctions, loadXbrl, sub]);

  const sanctionsColumns = useMemo<DataTableColumn<SanctionsItem>[]>(
    () => [
      {
        id: "name",
        header: "Объект / Судно / Кошелёк",
        accessor: (it) => `${it.name} ${it.country} ${it.kind}`,
        sortable: true,
        render: (it) => (
          <div>
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--bear)]" />
              <span>{it.name}</span>
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              {it.kind.toUpperCase()} · {it.country}
            </div>
          </div>
        ),
      },
      {
        id: "ident",
        header: "Идентификатор",
        mono: true,
        accessor: (it) => it.imo || it.wallet || it.ticker || "",
        sortable: true,
        render: (it) => (
          <span className="text-[10.5px] text-[var(--text-secondary)]">
            {it.imo ? `IMO ${it.imo} / MMSI ${it.mmsi}` : it.wallet ? `${it.wallet.slice(0, 14)}…` : it.ticker || "—"}
          </span>
        ),
      },
      {
        id: "programs",
        header: "Программы санкций",
        accessor: (it) => it.programs.join(" "),
        render: (it) => (
          <div className="flex flex-wrap gap-1">
            {it.programs.map((p) => (
              <span
                key={p}
                className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
              >
                {p}
              </span>
            ))}
          </div>
        ),
      },
      {
        id: "listed_date",
        header: "Дата",
        mono: true,
        accessor: (it) => it.listed_date,
        sortable: true,
        render: (it) => <span className="text-[var(--text-muted)]">{it.listed_date}</span>,
      },
      {
        id: "reason",
        header: "Основание",
        accessor: (it) => it.reason,
        render: (it) => <span className="line-clamp-2 text-[var(--text-secondary)]">{it.reason}</span>,
      },
    ],
    [],
  );

  const ftdColumns = useMemo<DataTableColumn<FtdItem>[]>(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        accessor: (r) => `${r.symbol} ${r.name}`,
        sortable: true,
        render: (r) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={r.symbol} size={20} />
            <div>
              <div className="font-mono font-semibold text-[var(--text-primary)]">{r.symbol}</div>
              <div className="text-[10px] text-[var(--text-muted)]">{r.name}</div>
            </div>
          </div>
        ),
      },
      {
        id: "ftd_shares",
        header: "FTD (акций)",
        align: "right",
        mono: true,
        accessor: (r) => r.ftd_shares,
        sortable: true,
        render: (r) => <span>{r.ftd_shares.toLocaleString("en-US")}</span>,
      },
      {
        id: "ftd_usd",
        header: "FTD ($)",
        align: "right",
        mono: true,
        accessor: (r) => r.ftd_usd,
        sortable: true,
        render: (r) => <span>${(r.ftd_usd / 1e6).toFixed(1)}M</span>,
      },
      {
        id: "short_vol_pct",
        header: "Short Vol %",
        align: "right",
        mono: true,
        accessor: (r) => r.short_vol_pct,
        sortable: true,
        render: (r) => (
          <span className={r.short_vol_pct >= 50 ? "font-semibold text-[var(--accent-amber)]" : ""}>
            {r.short_vol_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "days_to_cover",
        header: "DTC",
        align: "right",
        mono: true,
        accessor: (r) => r.days_to_cover,
        sortable: true,
        render: (r) => <span>{r.days_to_cover.toFixed(1)}д</span>,
      },
      {
        id: "squeeze_score",
        header: "Риск сквиза",
        align: "right",
        mono: true,
        accessor: (r) => r.squeeze_score,
        sortable: true,
        render: (r) => (
          <span
            className={`rounded-[3px] px-1.5 py-0.5 text-[10px] font-semibold ${
              r.squeeze_score >= 80
                ? "bg-[var(--bear)]/15 text-[var(--bear)]"
                : "bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
            }`}
          >
            {r.squeeze_score}/100
          </span>
        ),
      },
    ],
    [],
  );

  const eftsColumns = useMemo<DataTableColumn<EftsHit>[]>(
    () => [
      {
        id: "entity",
        header: "Эмитент / Форма",
        accessor: (h) => `${h.entity} ${h.ticker} ${h.form} ${h.tag}`,
        sortable: true,
        render: (h) => (
          <div className="flex items-center gap-2">
            {h.ticker ? <AssetIcon symbol={h.ticker} size={20} /> : null}
            <div>
              <div className="font-semibold text-[var(--text-primary)]">
                {h.entity}{" "}
                <span className="font-mono text-[10px] text-[var(--accent-blue)]">[{h.form}]</span>
              </div>
              <span className="rounded-[2px] border border-[var(--border-subtle)] px-1 py-0.2 font-mono text-[9.5px] text-[var(--text-muted)]">
                {h.tag}
              </span>
            </div>
          </div>
        ),
      },
      {
        id: "snippet",
        header: "Фрагмент отчёта SEC",
        accessor: (h) => h.snippet,
        render: (h) => <span className="line-clamp-2 text-[var(--text-secondary)]">{h.snippet}</span>,
      },
      {
        id: "filed",
        header: "Дата",
        align: "right",
        mono: true,
        accessor: (h) => h.filed,
        sortable: true,
        render: (h) => <span className="text-[var(--text-muted)]">{h.filed}</span>,
      },
      {
        id: "link",
        header: "SEC",
        align: "right",
        render: (h) => (
          <a
            href={h.url}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 font-semibold text-[var(--accent-blue)] hover:underline"
          >
            SEC <ExternalLink className="h-3 w-3" />
          </a>
        ),
      },
    ],
    [],
  );

  const ldaColumns = useMemo<DataTableColumn<LobbyItem>[]>(
    () => [
      {
        id: "company",
        header: "Компания",
        accessor: (it) => `${it.company} ${it.ticker}`,
        sortable: true,
        render: (it) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={it.ticker} size={20} />
            <div>
              <span className="font-medium text-[var(--text-primary)]">{it.company}</span>{" "}
              <span className="font-mono text-[10px] text-[var(--text-muted)]">({it.ticker})</span>
            </div>
          </div>
        ),
      },
      {
        id: "spend_usd",
        header: "Расходы ($)",
        align: "right",
        mono: true,
        accessor: (it) => it.spend_usd,
        sortable: true,
        render: (it) => <span className="font-semibold">${(it.spend_usd / 1e6).toFixed(1)}M</span>,
      },
      {
        id: "qoq_pct",
        header: "QoQ %",
        align: "right",
        mono: true,
        accessor: (it) => it.qoq_pct,
        sortable: true,
        render: (it) => (
          <span style={{ color: it.qoq_pct >= 0 ? "var(--bull)" : "var(--bear)" }}>
            {it.qoq_pct >= 0 ? "+" : ""}
            {it.qoq_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "agencies",
        header: "Ведомства",
        accessor: (it) => it.agencies,
        sortable: true,
        render: (it) => <span className="text-[var(--text-secondary)]">{it.agencies}</span>,
      },
      {
        id: "issues",
        header: "Направления",
        accessor: (it) => it.issues,
        render: (it) => <span className="text-[var(--text-muted)]">{it.issues}</span>,
      },
    ],
    [],
  );

  return (
    <div className="space-y-3">
      {!controlledTab && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
          <div className="flex flex-wrap gap-1">
            {(
              [
                ["sanctions", "Санкции (OpenSanctions)"],
                ["ftd", "Шорты / FTD"],
                ["xbrl_efts", "SEC XBRL & EFTS"],
                ["lda", "Лоббизм Сената (LDA)"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setInternalTab(id)}
                className={`h-7 rounded-[4px] border px-2.5 text-[11px] font-semibold transition-colors ${
                  sub === id
                    ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                    : "border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={dossier ? "grid grid-cols-1 gap-3 lg:grid-cols-12" : ""}>
        <div className={dossier ? "min-w-0 lg:col-span-8" : "min-w-0"}>
          {/* 1. OpenSanctions Screener */}
          {sub === "sanctions" && (
            <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[220px] flex-1">
                  <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={sancQ}
                    onChange={(e) => setSancQ(e.target.value)}
                    placeholder="Поиск: компания, банк, судно (IMO/MMSI), тикер, OFAC кошелёк…"
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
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
                    className={`h-8 rounded-[4px] border px-2.5 text-[11px] font-medium transition-colors ${
                      sancKind === k
                        ? "border-[var(--border-strong)] bg-[var(--bg-elevated)] font-semibold text-[var(--text-primary)]"
                        : "border-[var(--border-subtle)] bg-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {sancLoading ? (
                <TableSkeleton rows={5} columns={5} borderless />
              ) : (
                <DataTable
                  tableId="ownership-sanctions"
                  columns={sanctionsColumns}
                  data={sancItems}
                  getRowId={(it) => it.id}
                  emptyText="Совпадений в списках OpenSanctions не найдено"
                  onRowClick={(it) =>
                    setDossier({
                      title: it.name,
                      subtitle: `${it.kind.toUpperCase()} · ${it.country} · Риск: ${it.risk_level}`,
                      ticker: it.ticker,
                      rows: [
                        { label: "Дата включения", value: it.listed_date },
                        { label: "Программы", value: it.programs.join(", ") || "—" },
                        {
                          label: "Идентификатор",
                          value: it.imo ? `IMO ${it.imo} / MMSI ${it.mmsi}` : it.wallet || it.ticker || "—",
                        },
                        {
                          label: "Связанные лица",
                          value: it.linked_entities.join(", ") || "—",
                        },
                      ],
                      note: it.reason,
                    })
                  }
                />
              )}
            </div>
          )}

          {/* 2. Short Squeeze & FTD Monitor */}
          {sub === "ftd" && (
            <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <input
                  type="text"
                  value={ftdQ}
                  onChange={(e) => setFtdQ(e.target.value)}
                  placeholder="Фильтр тикера (GME, MSTR, NVDA, SLV…)"
                  className="h-8 w-64 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                />
                <span className="text-[11px] text-[var(--text-muted)]">
                  Клик по строке → досье и переход к графику
                </span>
              </div>
              {ftdLoading ? (
                <TableSkeleton rows={6} columns={6} borderless />
              ) : (
                <DataTable
                  tableId="ownership-ftd"
                  columns={ftdColumns}
                  data={ftdItems}
                  getRowId={(r) => r.symbol}
                  emptyText="Нет данных Reg SHO / FTD"
                  onRowClick={(r) =>
                    setDossier({
                      title: `${r.symbol} — ${r.name}`,
                      subtitle: `FINRA Reg SHO · Отчёт от ${r.date}`,
                      ticker: r.symbol,
                      rows: [
                        { label: "FTD (акций)", value: r.ftd_shares.toLocaleString("en-US") },
                        { label: "FTD ($)", value: `$${(r.ftd_usd / 1e6).toFixed(2)}M` },
                        { label: "Short Volume %", value: `${r.short_vol_pct.toFixed(1)}%` },
                        { label: "Days to Cover", value: `${r.days_to_cover.toFixed(1)} дн.` },
                        { label: "Индекс сквиза", value: `${r.squeeze_score}/100` },
                      ],
                    })
                  }
                />
              )}
            </div>
          )}

          {/* 3. SEC XBRL DCF & SEC EFTS Full-Text Radar */}
          {sub === "xbrl_efts" && (
            <div className="space-y-3">
              {/* XBRL Card */}
              <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    {["AAPL", "NVDA", "MSFT", "TSLA"].map((sym) => (
                      <button
                        key={sym}
                        type="button"
                        onClick={() => setXbrlTicker(sym)}
                        className={`h-7 rounded-[4px] border px-2.5 font-mono text-xs font-semibold ${
                          xbrlTicker === sym
                            ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {sym}
                      </button>
                    ))}
                  </div>
                  <label className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                    <span>
                      WACC: <strong className="font-mono text-[var(--text-primary)]">{wacc.toFixed(1)}%</strong>
                    </span>
                    <input type="range" min={6} max={15} step={0.5} value={wacc} onChange={(e) => setWacc(Number(e.target.value))} />
                  </label>
                  <label className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                    <span>
                      Terminal Growth: <strong className="font-mono text-[var(--text-primary)]">{tg.toFixed(1)}%</strong>
                    </span>
                    <input type="range" min={1} max={5} step={0.25} value={tg} onChange={(e) => setTg(Number(e.target.value))} />
                  </label>
                </div>

                {xbrlLoading || !xbrl ? (
                  <KpiGridSkeleton count={5} />
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-2 font-mono tabular-nums md:grid-cols-5">
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                        <div className="font-sans text-[10px] text-[var(--text-muted)]">Справедливая цена DCF</div>
                        <div className="text-base font-semibold text-[var(--text-primary)]">
                          ${xbrl.dcf.fair_value_usd.toFixed(2)}
                        </div>
                        <div
                          className="text-[11px]"
                          style={{ color: xbrl.dcf.upside_pct >= 0 ? "var(--bull)" : "var(--bear)" }}
                        >
                          {xbrl.dcf.upside_pct >= 0 ? "+" : ""}
                          {xbrl.dcf.upside_pct}% к рынку (${xbrl.price_usd})
                        </div>
                      </div>
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                        <div className="font-sans text-[10px] text-[var(--text-muted)]">Reverse-DCF Implied CAGR</div>
                        <div className="text-base font-semibold text-[var(--text-primary)]">
                          {xbrl.dcf.reverse_dcf_implied_cagr_pct}% / год
                        </div>
                        <div className="font-sans text-[10px] text-[var(--text-muted)]">Заложенный рост FCF</div>
                      </div>
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                        <div className="font-sans text-[10px] text-[var(--text-muted)]">Выручка / EBITDA</div>
                        <div className="text-sm font-semibold text-[var(--text-primary)]">
                          ${xbrl.fundamentals.revenue_b}B / ${xbrl.fundamentals.ebitda_b}B
                        </div>
                      </div>
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                        <div className="font-sans text-[10px] text-[var(--text-muted)]">Свободный поток (FCF)</div>
                        <div className="text-sm font-semibold text-[var(--text-primary)]">
                          ${xbrl.fundamentals.fcf_b}B
                        </div>
                      </div>
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                        <div className="font-sans text-[10px] text-[var(--text-muted)]">Кэш / Долг</div>
                        <div className="text-sm font-semibold text-[var(--text-primary)]">
                          ${xbrl.fundamentals.cash_b}B / ${xbrl.fundamentals.debt_b}B
                        </div>
                      </div>
                    </div>

                    <div className="rounded-[4px] border border-[var(--accent-amber)]/30 bg-[var(--accent-amber)]/5 p-2.5 text-[11px]">
                      <div className="font-semibold text-[var(--text-primary)]">
                        10-K / 10-Q Risk Factor Diff ({xbrl.entity_name} · CIK {xbrl.cik}) — {xbrl.risk_diff_10k.risk_delta_score}
                      </div>
                      <div className="mt-1 text-[var(--text-muted)]">
                        <strong>Прошлый квартал:</strong> {xbrl.risk_diff_10k.previous_quarter_summary}
                      </div>
                      <div className="mt-1 text-[var(--text-primary)]">
                        <strong>Новые риски:</strong>{" "}
                        {Array.isArray(xbrl.risk_diff_10k.new_risks_added)
                          ? xbrl.risk_diff_10k.new_risks_added.join("; ")
                          : xbrl.risk_diff_10k.new_risks_added}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* EFTS Card */}
              <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={eftsQ}
                    onChange={(e) => setEftsQ(e.target.value)}
                    placeholder="Полнотекстовый поиск SEC EFTS по 8-K, 10-K, 424B5…"
                    className="h-8 min-w-[200px] flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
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
                      className={`h-8 rounded-[4px] border px-2.5 text-[11px] font-medium ${
                        eftsPreset === p && !eftsQ
                          ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                          : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                {eftsLoading ? (
                  <TableSkeleton rows={4} columns={4} borderless />
                ) : (
                  <DataTable
                    tableId="ownership-sec-efts"
                    columns={eftsColumns}
                    data={eftsHits}
                    getRowId={(h, idx) => `${h.entity}-${h.filed}-${idx}`}
                    emptyText="Совпадений в SEC EFTS не найдено"
                    onRowClick={(h) =>
                      setDossier({
                        title: `${h.entity} [${h.form}]`,
                        subtitle: `Тег: ${h.tag} · Подано: ${h.filed}`,
                        ticker: h.ticker,
                        rows: [
                          { label: "Форма SEC", value: h.form },
                          { label: "Дата подачи", value: h.filed },
                          { label: "Категория", value: h.tag },
                        ],
                        note: h.snippet,
                        externalUrl: h.url,
                      })
                    }
                  />
                )}
              </div>
            </div>
          )}

          {/* 4. US Senate LDA Lobbying */}
          {sub === "lda" && (
            <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              {ldaNote && (
                <div className="rounded-[4px] border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2.5 py-1.5 text-[11px] text-[var(--accent-amber)]">
                  {ldaNote}
                </div>
              )}
              <input
                type="text"
                value={ldaQ}
                onChange={(e) => setLdaQ(e.target.value)}
                placeholder="Поиск компании или ведомства (Meta, Amazon, DoD, SEC…)"
                className="h-8 w-72 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
              />
              {ldaLoading ? (
                <TableSkeleton rows={5} columns={5} borderless />
              ) : (
                <DataTable
                  tableId="ownership-senate-lda"
                  columns={ldaColumns}
                  data={ldaItems}
                  getRowId={(it) => it.ticker}
                  emptyText="Нет данных US Senate LDA"
                  onRowClick={(it) =>
                    setDossier({
                      title: `${it.company} (${it.ticker})`,
                      subtitle: "US Senate Lobbying Disclosure Act (LDA)",
                      ticker: it.ticker,
                      rows: [
                        { label: "Расходы за квартал", value: `$${(it.spend_usd / 1e6).toFixed(2)}M` },
                        { label: "Динамика QoQ", value: `${it.qoq_pct >= 0 ? "+" : ""}${it.qoq_pct.toFixed(1)}%` },
                        { label: "Целевые ведомства", value: it.agencies },
                      ],
                      note: it.issues,
                    })
                  }
                />
              )}
            </div>
          )}
        </div>

        {/* Right Split-View Dossier */}
        {dossier && (
          <aside className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-4">
            <div className="mb-2 flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
              <div className="min-w-0">
                <h4 className="truncate text-xs font-semibold text-[var(--text-primary)]">{dossier.title}</h4>
                <p className="text-[10.5px] text-[var(--text-muted)]">{dossier.subtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setDossier(null)}
                aria-label="Закрыть досье"
                title="Закрыть (Esc)"
                className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-muted)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-panel)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3.5" />
              </button>
            </div>

            <div className="space-y-1.5 text-[11px]">
              {dossier.rows.map((r) => (
                <div key={r.label} className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)]/50 pb-1">
                  <span className="text-[var(--text-muted)]">{r.label}</span>
                  <span className="text-right font-mono font-medium text-[var(--text-primary)]">{r.value}</span>
                </div>
              ))}
              {dossier.note && (
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {dossier.note}
                </div>
              )}
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              {dossier.ticker && (
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: dossier.ticker! } })}
                  className="h-7 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-[11px] font-semibold text-white hover:opacity-90"
                >
                  Открыть {dossier.ticker} →
                </button>
              )}
              {dossier.externalUrl && (
                <a
                  href={dossier.externalUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11px] font-medium text-[var(--accent-blue)] hover:underline"
                >
                  Первоисточник SEC <ExternalLink className="size-3" />
                </a>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
