import { type FormEvent, useRef, useState } from "react";

import { notify } from "@/components/ui/toast";
import { FormField, MISSING_VALUE, StatusIndicator, TerminalButton, TerminalInput } from "@/design-system";
import { apiRequestRaw } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";

import {
  availableMonitorActions,
  connectionStatus,
  type MonitorAction,
  type MonitorConnection,
  monitoringPath,
  registeredConnection,
} from "./monitor-directory";

const selectStyle =
  "h-[var(--control-md)] w-full rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] px-2 text-sm";

function useMonitorMutation() {
  const { t } = useI18n();
  const pending = useRef(false);
  const operation = useRef<{ intent: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(path: string, fields?: Record<string, string>, password?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const intent = JSON.stringify([path, fields]);
    try {
      if (operation.current?.intent !== intent) operation.current = { intent, key: crypto.randomUUID() };
      const response = await apiRequestRaw(path, {
        method: "POST",
        headers: { "Idempotency-Key": operation.current.key },
        body: password ? JSON.stringify({ ...fields, investor_password: password }) : undefined,
      });
      if (!response.ok) {
        if (response.status < 500) operation.current = null;
        setError(
          response.status === 409
            ? path === monitoringPath
              ? t.monitorDirectory.conflict
              : t.monitorDirectory.stateConflict
            : response.status === 403
              ? t.monitorDirectory.forbidden
              : response.status === 422
                ? t.monitorDirectory.invalid
                : t.monitorDirectory.requestFailed,
        );
        return;
      }
      const result = (await response.json()) as { connection_id: string };
      operation.current = null;
      return result;
    } catch {
      setError(t.monitorDirectory.requestFailed);
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  return { run, busy, error, clearError: () => setError("") };
}

function takePassword(form: HTMLFormElement) {
  const input = form.elements.namedItem("investor_password") as HTMLInputElement | null;
  const password = input?.value;
  if (input) input.value = "";
  return password;
}

function InvestorPassword({ id }: { id: string }) {
  const { t } = useI18n();
  return (
    <FormField label={t.monitorDirectory.password} htmlFor={id} hint={t.monitorDirectory.passwordHint}>
      <TerminalInput id={id} name="investor_password" type="password" autoComplete="off" required maxLength={128} />
    </FormField>
  );
}

export function MonitorRegistrationForm({
  servers,
  companies,
  onRegistered,
}: {
  servers: string[];
  companies: Record<string, string>;
  onRegistered: (connection: MonitorConnection) => void;
}) {
  const { t } = useI18n();
  const copy = t.monitorDirectory;
  const { run, busy, error } = useMonitorMutation();
  const brokers = [...new Set(servers.map((server) => companies[server] ?? "Exness"))];
  const [broker, setBroker] = useState("");
  const activeBroker = brokers.includes(broker) ? broker : brokers[0];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const login = String(values.get("login") ?? "");
    const name = String(values.get("name") ?? "").trim() || `MT5 ${login}`;
    const server = String(values.get("server") ?? "");
    const fields = { name, login, server };
    const result = await run(monitoringPath, fields, takePassword(form));
    if (result) {
      onRegistered(registeredConnection(result.connection_id, fields, activeBroker));
      notify.success(copy.registered);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-3" disabled={busy}>
        <FormField label={copy.accountName} htmlFor="monitor-name">
          <TerminalInput id="monitor-name" name="name" maxLength={120} />
        </FormField>
        <FormField label={t.monitorBootstrap.broker} htmlFor="monitor-broker">
          <select
            id="monitor-broker"
            className={selectStyle}
            value={activeBroker}
            onChange={(e) => setBroker(e.target.value)}
          >
            {brokers.map((company) => (
              <option key={company}>{company}</option>
            ))}
          </select>
        </FormField>
        <FormField label={copy.login} htmlFor="monitor-login">
          <TerminalInput id="monitor-login" name="login" inputMode="numeric" pattern="[1-9][0-9]{0,19}" required />
        </FormField>
        <FormField label={t.monitorBootstrap.server} htmlFor="monitor-server">
          <select id="monitor-server" key={activeBroker} name="server" className={selectStyle} required defaultValue="">
            <option value="" disabled>
              {copy.chooseServer}
            </option>
            {servers
              .filter((server) => (companies[server] ?? "Exness") === activeBroker)
              .map((server) => (
                <option key={server}>{server}</option>
              ))}
          </select>
        </FormField>
        <InvestorPassword id="monitor-password" />
        {error && (
          <p role="alert" className="text-sm text-[var(--color-loss)]">
            {error}
          </p>
        )}
        <TerminalButton type="submit" variant="primary" loading={busy}>
          {copy.register}
        </TerminalButton>
      </fieldset>
    </form>
  );
}

export function sourceLabel(source: MonitorConnection["primary_source"]) {
  return source === "MT5_MONITORING"
    ? "MT5 Monitoring"
    : source === "TRADING_BRIDGE"
      ? "Trading Bridge"
      : MISSING_VALUE;
}

export function MonitorStatus({ connection, now }: { connection: MonitorConnection; now: number }) {
  const { t } = useI18n();
  const status = connectionStatus(connection, now);
  const labels: Record<string, string> = { ...t.monitorBootstrap, ...t.monitorStatuses };
  const error =
    status.endsWith("_FAILED") ||
    ["MASTER", "IDENTITY_MISMATCH", "INVESTOR_ACCESS_UNVERIFIED", "ERROR"].includes(status);
  const warning = ["STALE", "WAITING_CAPACITY", "DISCONNECTED"].includes(status);
  return (
    <StatusIndicator
      className="whitespace-normal"
      tone={error ? "error" : warning ? "warning" : status === "LIVE" ? "live" : "neutral"}
      label={labels[status] ?? status}
      title={status}
    />
  );
}

export function MonitorTime({ ms }: { ms: number | null }) {
  const { language } = useI18n();
  if (ms == null || !Number.isFinite(ms)) return MISSING_VALUE;
  const date = new Date(ms);
  return (
    <time className="whitespace-nowrap tabular-nums" dateTime={date.toISOString()}>
      {date.toLocaleString(language, { dateStyle: "short", timeStyle: "medium", timeZone: "UTC" })} UTC
    </time>
  );
}

const confirmations = new Set<MonitorAction>([
  "stop",
  "resync",
  "rotate",
  "disconnect",
  "prefer-monitor",
  "prefer-bridge",
]);

export function MonitorConnectionInspector({
  connection,
  isAdmin,
  now,
  lastUpdatedAt,
  ledgerEnabled,
  onChanged,
}: {
  connection: MonitorConnection;
  isAdmin: boolean;
  now: number;
  lastUpdatedAt: number | null;
  ledgerEnabled: boolean;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const copy = t.monitorDirectory;
  const [action, setAction] = useState<MonitorAction>();
  const { run, busy, error, clearError } = useMonitorMutation();
  const allowed = availableMonitorActions(connection, isAdmin, now);
  const state = connectionStatus(connection, now);
  const diagnostics: Record<string, string> = t.monitorDiagnostics;
  const access: Record<string, string> = {
    ...t.monitorBootstrap,
    ...t.monitorStatuses,
    INVESTOR_VERIFIED: copy.verified,
  };
  const actionConfirmations: Partial<Record<MonitorAction, string>> = t.monitorConfirmations;
  const currentAction = action && allowed.includes(action) ? action : undefined;
  const sourceActions = allowed.filter((id) => id.startsWith("prefer-"));

  async function perform(selected: MonitorAction, form?: HTMLFormElement) {
    if (busy || !allowed.includes(selected)) return;
    const password = form && selected === "rotate" ? takePassword(form) : undefined;
    const result = await run(`${monitoringPath}/${connection.id}/${selected}`, undefined, password);
    if (result) {
      setAction(undefined);
      onChanged();
      notify.success(copy.actionAccepted);
    }
  }

  function actionButton(id: MonitorAction) {
    return (
      <TerminalButton
        key={id}
        size="sm"
        disabled={busy}
        variant={id === "disconnect" ? "destructive" : "secondary"}
        onClick={() => {
          clearError();
          if (confirmations.has(id)) setAction(id);
          else {
            setAction(undefined);
            void perform(id);
          }
        }}
      >
        {t.monitorActions[id]}
      </TerminalButton>
    );
  }

  return (
    <div className="flex flex-col gap-3 text-[12px]">
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 [&_dt]:text-[var(--text-secondary)]">
        <div>
          <dt>{copy.connectionStatus}</dt>
          <dd role="status">
            <MonitorStatus connection={connection} now={now} />
          </dd>
        </div>
        <div>
          <dt>{copy.lastUpdate}</dt>
          <dd>
            <MonitorTime ms={lastUpdatedAt ?? connection.captured_at_ms} />
          </dd>
        </div>
        <div>
          <dt>{copy.statusReceived}</dt>
          <dd>
            <MonitorTime ms={connection.status_received_at_ms ?? null} />
          </dd>
        </div>
        <div>
          <dt>{copy.primarySource}</dt>
          <dd>{sourceLabel(connection.primary_source)}</dd>
          {connection.pending_source && (
            <dd>
              {copy.pendingSource} · {sourceLabel(connection.pending_source)}
            </dd>
          )}
        </div>
        <div>
          <dt>{copy.investorAccess}</dt>
          <dd>
            {connection.access_status && state !== "STALE"
              ? (access[connection.access_status] ?? MISSING_VALUE)
              : copy.unverified}
          </dd>
        </div>
        <div>
          <dt>{copy.history}</dt>
          {connection.history_paused && <dd>{copy.paused}</dd>}
          {connection.history_from != null && connection.history_until != null ? (
            <dd>
              <MonitorTime ms={connection.history_from * 1_000} /> –{" "}
              <MonitorTime ms={connection.history_until * 1_000} />
            </dd>
          ) : !connection.history_paused && <dd>{copy.awaitingHistory}</dd>}
        </div>
        <div>
          <dt>Balance Ledger</dt>
          <dd>
            {!connection.account_id ? copy.awaitingAccount : ledgerEnabled ? copy.ledgerBelow : copy.ledgerUnavailable}
          </dd>
        </div>
      </dl>
      {diagnostics[state] && (
        <p className="text-[var(--color-loss)]">
          {diagnostics[state]} ({state})
        </p>
      )}
      {connection.history_error && (
        <p className="text-[var(--color-warning)]">
          {connection.history_error === "SPOOL_FULL" ? copy.spoolFull : copy.historyUnavailable}
        </p>
      )}
      {isAdmin && (
        <div className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-2">
          <div className="flex flex-wrap gap-1.5">
            {allowed.filter((id) => !id.startsWith("prefer-")).map(actionButton)}
          </div>
          {sourceActions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[var(--text-secondary)]">{copy.primarySource}</span>
              {sourceActions.map(actionButton)}
            </div>
          )}
          {currentAction && (
            <form
              key={currentAction}
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(currentAction, event.currentTarget);
              }}
            >
              <p>
                {connection.name} · {t.monitorActions[currentAction]}
              </p>
              {currentAction === "rotate" && <InvestorPassword id="monitor-rotate-password" />}
              <p className="text-[var(--text-secondary)]">{actionConfirmations[currentAction]}</p>
              <div className="flex flex-wrap gap-1.5">
                <TerminalButton
                  size="sm"
                  type="submit"
                  loading={busy}
                  variant={currentAction === "disconnect" ? "destructive" : "primary"}
                >
                  {t.common.confirm}
                </TerminalButton>
                <TerminalButton
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setAction(undefined);
                    clearError();
                  }}
                >
                  {t.common.cancel}
                </TerminalButton>
              </div>
            </form>
          )}
          {busy && !currentAction && <p role="status">{t.common.processing}</p>}
          {error && (
            <p role="alert" className="text-[var(--color-loss)]">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
