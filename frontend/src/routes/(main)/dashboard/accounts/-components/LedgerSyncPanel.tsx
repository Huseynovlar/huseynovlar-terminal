import { useEffect, useRef, useState } from "react";

import { MISSING_VALUE } from "@/design-system";
import { apiRequest } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";

import { balanceDifference, brokerTime, coveredTime, period } from "./ledger-sync-format";

type Range = [number, number];
interface SyncStatus {
  state: string;
  source?: string;
  available?: Range;
  confirmed?: Range[];
  gaps?: Range[];
  window_start?: number;
  cursor_msc?: number;
  cursor_ticket?: string;
  processed?: number;
  operations?: number;
  verified_operations?: number;
  last_ack?: string;
  last_sync?: string;
  last_reconciliation?: string;
  financial_status?: string;
  reconciliation_phase?: string;
  financial_interval?: Range;
  reason?: string;
  delivery_reason?: string;
  difference?: string;
  difference_usd?: string;
  currency?: string;
}

const reasons: Record<string, string> = {
  RANGE_REGRESSION: "Верхняя граница истории брокера отступила",
  COVERAGE_GAP: "Подтверждён пропуск покрытия",
  DELIVERY_RETRY: "Bridge повторит отправку",
  BROKER_READ_FAILED: "Bridge не смог подготовить страницу истории",
  INVALID_BATCH: "Backend отклонил пакет",
  SERVER_BACKPRESSURE: "Сервер ограничил частоту запросов",
  LEASE_EXPIRED: "Bridge не продлил аренду",
  AMBIGUOUS_BOUNDARY: "Операция и снимок попали в одну секунду",
  AMBIGUOUS_CLOCK: "Границы по времени брокера неоднозначны",
  AWAITING_RECONCILIATION: "Ожидается сверка текущей ревизии",
  CONFLICTING_EVIDENCE: "Источники расходятся",
  MISSING_COVERED_ANCHORS: "Нет двух снимков в доставленном периоде",
  OBSERVATIONS_MATCH: "Снимки согласованы. Для верификации нужна выписка",
  INTERVAL_LIMIT: "Интервал превышает лимит проверки",
  BALANCE_DIFFERENCE: "Изменение баланса расходится с операциями",
  CREDIT_DIFFERENCE: "Изменение кредита расходится с операциями",
  UNRESOLVED_POSTING: "Нет точного подтверждения суммы операции",
  UNRESOLVED_CREDIT: "Нет подтверждения кредитной части",
  MISSING_CREDIT: "В снимке отсутствует кредит",
  STATEMENT: "Сверка по выписке брокера",
};

function instant(value?: string) {
  return value ? new Date(value).toLocaleString("ru-RU") : MISSING_VALUE;
}

export function LedgerSyncPanel({ accountId }: { accountId: string }) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const privacy = useTerminalStore((s) => s.privacyMode);
  const refresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    let next = 0;
    async function load() {
      if (busy || Date.now() < next) return;
      busy = true;
      next = Date.now() + 10_000;
      try {
        const result = await apiRequest<SyncStatus>(`/accounts/${accountId}/ledger-sync`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setStatus(result);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        busy = false;
      }
    }
    refresh.current = load;
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [accountId]);
  useLiveEvents(["ledger.updated", "account_update", "snapshot"], (event) => {
    if (event.data?.account_id === accountId) refresh.current?.();
  });
  const rows =
    status && (status.available || status.source === "MT5_MONITORING") && !failed
      ? [
          ["Доступная история · время брокера", period(status.available)],
          ["Доставленные интервалы", status.confirmed?.length ? status.confirmed.map(period).join(" / ") : MISSING_VALUE],
          ["Покрытие доступного периода", status.available ? coveredTime(status.available, status.confirmed ?? []) : MISSING_VALUE],
          ["Текущее окно с", brokerTime(status.window_start)],
          ["Последний durable ACK", instant(status.last_ack)],
          [
            "Checkpoint",
            status.last_ack
              ? brokerTime(status.cursor_msc ?? status.window_start) +
                (status.cursor_ticket ? ` · #${privacy ? "••••" : status.cursor_ticket}` : "")
              : MISSING_VALUE,
          ],
          ["Обработано с повторами / уникальных в Ledger", `${status.processed ?? MISSING_VALUE} / ${status.operations ?? MISSING_VALUE}`],
          ["Последняя полная доставка", instant(status.last_sync)],
          ["Пропуски доставки", status.gaps?.length ? status.gaps.map(period).join(" / ") : status.gaps ? "Не обнаружены" : MISSING_VALUE],
          [
            "Финансовая сверка",
            status.reconciliation_phase === "RECONCILING" ? "Выполняется" : instant(status.last_reconciliation),
          ],
          ["Достоверность периода", status.financial_status],
          ["Подтверждённых операций", status.verified_operations],
          ["Период сверки", period(status.financial_interval)],
          [
            "Расхождение баланса",
            balanceDifference(status.difference, status.currency, status.difference_usd, privacy),
          ],
          ["Основание", reasons[status.reason ?? ""] ?? MISSING_VALUE],
        ]
      : [];
  return (
    <section aria-label="Синхронизация Ledger">
      <h3 className="text-xs font-semibold">
        Доставка истории · {failed ? "Статус недоступен" : (status?.state ?? "Загрузка")}
      </h3>
      {status?.delivery_reason && !failed && <p className="text-xs">{reasons[status.delivery_reason]}</p>}
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2 xl:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0 text-xs">
            <dt className="text-[var(--text-secondary)]">{label}</dt>
            <dd className="break-words tabular-nums">{value ?? MISSING_VALUE}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
