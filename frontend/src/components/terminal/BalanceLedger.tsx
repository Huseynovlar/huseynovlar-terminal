import { useEffect, useRef, useState } from "react";

import { balanceStepPath } from "./balance-history";
import { DataTable, type DataTableColumn, MISSING_VALUE, TerminalButton } from "@/design-system";
import { apiRequest } from "@/framework/api-client";
import { useLiveEvents, useLiveSocket } from "@/framework/use-live-socket";

export interface LedgerEvent {
  event_id: string;
  time_msc: number;
  segment?: string | null;
  currency: string;
  kind: string;
  status: string;
  balance_before: string | null;
  balance_delta: string | null;
  balance_after: string | null;
}

export function ledgerColumns<T extends { ledger?: LedgerEvent | null }>(
  masked: boolean,
  closing = false,
): DataTableColumn<T>[] {
  const fields = [
    ["balance_before", closing ? "Баланс перед закрывающим исполнением" : "Баланс до"],
    ["balance_delta", "Изменение баланса"],
    ["balance_after", closing ? "Баланс после закрывающего исполнения" : "Баланс после"],
  ] as const;
  const amounts: DataTableColumn<T>[] = fields.map(([id, header]) => {
    const value = ({ ledger }: T) => {
      if (masked) return "••••";
      return ledger?.[id] == null ? MISSING_VALUE : `${ledger[id]} ${ledger.currency}`;
    };
    return { id, header, align: "right", cellClassName: "financial-number", render: value, exportValue: value };
  });
  return [...amounts, {
    id: "ledger_status", header: "Сверка",
    render: row => row.ledger?.status ?? MISSING_VALUE,
    exportValue: row => row.ledger?.status ?? MISSING_VALUE,
  }];
}

interface LedgerPage { items: LedgerEvent[]; next_cursor: string | null; revision: string }
interface Summary {
  revision: string; currency: string; status: string; broker_balance: string | null;
  projected_balance: string | null; difference: string | null; anchor_msc: number | null; coverage: string;
}

export function AccountBalanceLedger({ accountId, masked }: { accountId: string; masked: boolean }) {
  const [view, setView] = useState<{ page: LedgerPage; summary: Summary } | null>(null);
  const [cursor, setCursor] = useState("");
  const [status, setStatus] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState(false);
  const revision = useRef("");
  const { connected } = useLiveSocket();
  useLiveEvents(["ledger.updated", "welcome"], (evt) => {
    if (evt.type === "ledger.updated") {
      if (evt.data?.account_id !== accountId || String(evt.data?.revision) === revision.current) return;
    }
    setCursor("");
    setRefresh((n) => n + 1);
  });
  useEffect(() => {
    function resync() { setCursor(""); setRefresh(n => n + 1); }
    window.addEventListener("ht:ws-resync", resync);
    return () => window.removeEventListener("ht:ws-resync", resync);
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    const base = `/accounts/${encodeURIComponent(accountId)}/balance-ledger`;
    const init: RequestInit = { signal: ctrl.signal, cache: "no-store" };
    setError(false);
    Promise.all([apiRequest<LedgerPage>(`${base}?limit=50&cursor=${encodeURIComponent(cursor)}&status=${encodeURIComponent(status)}`, init),
      apiRequest<Summary>(`${base}/summary`, init)]).then(([page, summary]) => {
      if (ctrl.signal.aborted) return;
      if (page.revision !== summary.revision) {
        setError(true);
        return;
      }
      revision.current = page.revision;
      setView({ page, summary });
    }).catch(() => { if (!ctrl.signal.aborted) { setView(null); setError(true); } });
    return () => ctrl.abort();
  }, [accountId, connected, cursor, refresh, status]);
  const formatted = (value: string | null) => masked ? "••••" : value == null ? MISSING_VALUE : `${value} ${view?.summary.currency}`;
  const path = masked || !view || status ? "" : balanceStepPath(view.page.items);
  return <section aria-label="История баланса" className="min-h-0 bg-[var(--bg-surface)]">
    <h2 className="text-sm font-semibold">История баланса</h2>
    <label className="text-xs">Состояние сверки <select value={status} className="h-[var(--control-sm)] bg-[var(--bg-control)]"
      onChange={e => { setStatus(e.target.value); setCursor(""); }}>
      <option value="">Все</option>
      {["VERIFIED", "RECONSTRUCTED", "UNVERIFIED", "MISMATCH", "UNAVAILABLE"].map(s => <option key={s}>{s}</option>)}
    </select></label>
    {error && <div role="status">Требуется обновление истории. <TerminalButton size="xs" onClick={() => {
      setCursor(""); setRefresh((n) => n + 1);
    }}>Обновить</TerminalButton></div>}
    {view && <p className="financial-number text-xs">
      Баланс брокера {formatted(view.summary.broker_balance)} · Реестр {formatted(view.summary.projected_balance)}
      {" · "}Расхождение {formatted(view.summary.difference)} · {view.summary.status} · Покрытие {view.summary.coverage}
      {" · "}Снимок {view.summary.anchor_msc == null ? MISSING_VALUE : new Date(view.summary.anchor_msc).toISOString()}
    </p>}
    {path && <svg viewBox="0 0 600 80" role="img" aria-label="Баланс счёта за показанный период"
      className="h-20 w-full text-[var(--color-primary)]">
      <path d={path} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" />
    </svg>}
    <DataTable tableId="account-balance-ledger" getRowId={r => r.ledger.event_id}
      loading={!view && !error} data={(view?.page.items ?? []).map(ledger => ({ ledger }))}
      enableExport={!masked} columns={[
        { id: "time", header: "Время (UTC)", render: r => new Date(r.ledger.time_msc).toISOString() },
        { id: "kind", header: "Операция", render: r => r.ledger.kind },
        ...ledgerColumns<{ ledger: LedgerEvent }>(masked),
      ]}/>
    {cursor && <TerminalButton size="xs" onClick={() => setCursor("")}>К началу</TerminalButton>}
    {view?.page.next_cursor && <TerminalButton size="xs" onClick={() => setCursor(view.page.next_cursor ?? "")}>
      Следующая страница
    </TerminalButton>}
  </section>;
}
