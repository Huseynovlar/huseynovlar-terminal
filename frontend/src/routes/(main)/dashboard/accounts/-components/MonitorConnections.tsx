import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { FormField, TerminalButton, TerminalInput } from "@/design-system";
import { useI18n } from "@/framework/i18n";
import { apiRequest } from "@/framework/api-client";

interface Connection {
  id: string;
  name: string;
  login: string;
  server: string;
  actual: string;
  captured_at_ms: number | null;
  desired: string;
  history_error: string | null;
  history_from: number | null;
  history_until: number | null;
  history_paused: boolean;
  pending_source: string | null;
  primary_source: string | null;
}

const path = "/accounts/monitoring";
const statuses: Record<string, string> = {
  WAITING_CAPACITY: "Нет свободного коллектора",
  PROVISIONING: "Ожидает назначения коллектора",
  AUTHENTICATING: "Проверяется вход в MT5",
  INVESTOR_ACCESS_UNVERIFIED: "Доступ инвестора не подтверждён",
  AUTH_FAILED: "MT5 отклонил вход",
  IDENTITY_MISMATCH: "Счёт или сервер не совпадает",
  BACKFILLING: "Загружается история",
  DISCONNECTED: "Соединение потеряно",
  LIVE: "Данные поступают",
  STOPPED: "Мониторинг остановлен",
  STALE: "Данные устарели",
  SPOOL_FULL: "Очередь заполнена, сбор остановлен",
  ERROR: "Ошибка коллектора",
};
const actions = {
  start: "Запустить",
  stop: "Остановить",
  reconnect: "Переподключить",
  "prefer-monitor": "Переключить на MT5 Monitoring",
  "prefer-bridge": "Переключить на Trading Bridge",
  "pause-history": "Приостановить загрузку истории",
  "resume-history": "Продолжить загрузку истории",
  resync: "Сверить историю",
  rotate: "Заменить пароль",
  disconnect: "Отключить",
} as const;

export function MonitorConnections({ servers, companies }: { servers: string[]; companies: Record<string, string> }) {
  const { t } = useI18n();
  const labels: Record<string, string> = { ...statuses, ...t.monitorBootstrap };
  const brokers = [...new Set(servers.map((server) => companies[server] ?? "Exness"))];
  const [broker, setBroker] = useState("");
  const activeBroker = brokers.includes(broker) ? broker : brokers[0];
  const [rows, setRows] = useState<Connection[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [action, setAction] = useState<keyof typeof actions>("start");
  const operation = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    setRows(await apiRequest<Connection[]>(path, { cache: "no-store" }));
  }, []);
  useEffect(() => {
    const update = () => {
      void refresh().catch(() => setError("Не удалось получить список подключений."));
    };
    update();
    const interval = window.setInterval(update, 5000);
    return () => window.clearInterval(interval);
  }, [refresh]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const password = form.elements.namedItem(
      "investor_password",
    ) as HTMLInputElement | null;
    if (password) password.value = "";
    setBusy(true);
    setError("");
    operation.current ??= crypto.randomUUID();
    const body =
      selected && action !== "rotate"
        ? undefined
        : JSON.stringify(Object.fromEntries(values));
    try {
      await apiRequest(selected ? `${path}/${selected}/${action}` : path, {
        method: "POST",
        headers: { "Idempotency-Key": operation.current },
        body,
      });
      operation.current = null;
      form.reset();
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Не удалось обновить подключение.",
      );
    } finally {
      setBusy(false);
    }
  }

  const current = rows.find((row) => row.id === selected);
  const selectStyle =
    "h-[var(--control-md)] w-full rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] px-2 text-sm";
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={submit}
      onChange={() => {
        operation.current = null;
      }}
    >
      <fieldset className="flex flex-col gap-3" disabled={busy}>
        <FormField label="Подключение" htmlFor="monitor-connection">
          <select
            id="monitor-connection"
            className={selectStyle}
            value={selected}
            onChange={(event) => {
              setSelected(event.target.value);
              setAction("start");
              setError("");
            }}
          >
            <option value="">{t.monitorBootstrap.newAccount}</option>
            {rows.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} · {row.login} · {row.server}
              </option>
            ))}
          </select>
        </FormField>
        {current ? (
          <>
            <p role="status">
              {labels[current.actual] ?? current.actual}
              {current.captured_at_ms && (
                <time dateTime={new Date(current.captured_at_ms).toISOString()}>
                  {" · "}{new Date(current.captured_at_ms).toLocaleString()}
                </time>
              )}
            </p>
            <p>
              Основной источник: {current.primary_source === "TRADING_BRIDGE" ? "Trading Bridge" : current.primary_source === "MT5_MONITORING" ? "MT5 Monitoring" : "—"}
              <br />
              {current.pending_source && <>Ожидается снимок {current.pending_source === "TRADING_BRIDGE" ? "Trading Bridge" : "MT5 Monitoring"}<br /></>}
              {current.history_error && <>{current.history_error === "SPOOL_FULL" ? "Очередь истории заполнена" : "История временно недоступна"}<br /></>}
              Получена история: {current.history_from == null ? "—" : new Date(current.history_from * 1000).toLocaleString()} — {current.history_until == null ? "—" : new Date(current.history_until * 1000).toLocaleString()}
            </p>
            <FormField label="Действие" htmlFor="monitor-action">
              <select
                id="monitor-action"
                className={selectStyle}
                value={action}
                onChange={(event) =>
                  setAction(event.target.value as keyof typeof actions)
                }
              >
                {Object.entries(actions).map(([id, label]) => (
                  <option
                    key={id}
                    value={id}
                    disabled={(id === "resync" && current.actual !== "LIVE") || (id === "pause-history" && current.history_paused) || (id === "resume-history" && !current.history_paused)}
                  >
                    {label}
                  </option>
                ))}
              </select>
            </FormField>
          </>
        ) : (
          <>
            <FormField label={t.monitorBootstrap.broker} htmlFor="monitor-broker">
              <select id="monitor-broker" className={selectStyle} value={activeBroker}
                onChange={(event) => setBroker(event.target.value)}>
                {brokers.map((company) => <option key={company}>{company}</option>)}
              </select>
            </FormField>
            <FormField label="Логин MT5" htmlFor="monitor-login">
              <TerminalInput
                id="monitor-login"
                name="login"
                inputMode="numeric"
                pattern="[1-9][0-9]{0,19}"
                required
              />
            </FormField>
            <FormField label={t.monitorBootstrap.server} htmlFor="monitor-server">
              <select
                key={activeBroker}
                id="monitor-server"
                name="server"
                className={selectStyle}
                required
                defaultValue=""
              >
                <option value="" disabled>
                  Выберите сервер
                </option>
                {servers.filter((server) => (companies[server] ?? "Exness") === activeBroker).map((server) => (
                  <option key={server}>{server}</option>
                ))}
              </select>
            </FormField>
          </>
        )}
        {(!selected || action === "rotate") && (
          <FormField
            label="Пароль инвестора"
            htmlFor="monitor-password"
            hint="Пароль доступа только для чтения из настроек брокерского счёта."
          >
            <TerminalInput
              key={selected}
              id="monitor-password"
              name="investor_password"
              type="password"
              autoComplete="off"
              required
              maxLength={128}
            />
          </FormField>
        )}
        {selected && action === "rotate" && (
          <label>
            <input type="checkbox" required /> Подтверждаю, что пароль даёт доступ только для чтения
          </label>
        )}
        {selected && (action === "stop" || action === "resync") && (
          <label key={action}>
            <input type="checkbox" required /> {action === "stop" ? "Подтверждаю остановку мониторинга" : "Подтверждаю повторную загрузку истории"}
          </label>
        )}
        {selected && action === "disconnect" && (
          <label>
            <input type="checkbox" required /> Подтверждаю отключение и удаление
            сохранённого пароля
          </label>
        )}
        {error && (
          <p role="alert" className="text-[var(--color-loss)]">
            {error}
          </p>
        )}
        <TerminalButton type="submit" disabled={busy}>
          {selected ? actions[action] : "Подключить для мониторинга"}
        </TerminalButton>
      </fieldset>
    </form>
  );
}
