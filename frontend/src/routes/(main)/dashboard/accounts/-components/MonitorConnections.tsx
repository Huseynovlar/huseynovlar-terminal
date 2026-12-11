import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";

import { notify } from "@/components/ui/toast";
import { FormField, MISSING_VALUE, SegmentedControl, StatusIndicator, TerminalButton, TerminalInput } from "@/design-system";
import { apiRequestRaw } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { exportFile } from "@/lib/export-file";

import { MonitorHistoryExport } from "./MonitorHistoryExport";

import {
  availableMonitorActions,
  type AccountMode,
  connectionStatus,
  type MonitorAction,
  type MonitorCatalog,
  type MonitorConnection,
  type MonitorServer,
  monitoringPath,
  registeredConnection,
} from "./monitor-directory";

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
  catalog,
  onRegistered,
}: {
  catalog: MonitorCatalog;
  onRegistered: (connection: MonitorConnection) => void;
}) {
  const { t } = useI18n();
  const copy = t.monitorDirectory;
  const id = useId();
  const { run, busy, error, clearError } = useMonitorMutation();
  const brokers = catalog.brokers ?? [{ id: "EXNESS", name: "Exness" }];
  const [broker, setBroker] = useState(brokers[0]?.id ?? "EXNESS");
  const [mode, setMode] = useState<AccountMode>("DEMO");
  const [entered, setEntered] = useState("");
  const [check, setCheck] = useState<{ query: string; status: number; entry?: MonitorServer }>();
  const name = entered.trim();
  const query = name ? JSON.stringify([broker, mode, name]) : "";
  const result = check?.query === query ? check : undefined;
  const selected = result?.entry;
  const checking = Boolean(query && !result);
  const servers = catalog.entries?.filter((entry) =>
    entry.account_mode === mode && (entry.broker_id ?? "EXNESS") === broker && entry.admitted,
  ) ?? [];

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await apiRequestRaw(`${monitoringPath}/discover`, {
          method: "POST",
          body: JSON.stringify({ broker_id: broker, server: name, account_mode: mode }),
          signal: controller.signal,
        });
        const entry: MonitorServer | undefined = response.ok ? await response.json() : undefined;
        if (!controller.signal.aborted) setCheck({ query, status: response.status, entry });
      } catch {
        if (!controller.signal.aborted) setCheck({ query, status: 0 });
      }
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, broker, name, mode]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !selected?.admitted) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const login = String(values.get("login") ?? "");
    const label = String(values.get("name") ?? "").trim() || `MT5 ${login}`;
    const fields = { name: label, login, server: selected.server };
    const registered = await run(monitoringPath, { ...fields, broker_id: broker, account_mode: mode }, takePassword(form));
    if (registered) {
      onRegistered(registeredConnection(registered.connection_id, fields, selected.company, mode));
      notify.success(copy.registered);
    }
  }

  const lookupError = result && !selected
    ? ({
        403: copy.forbidden,
        404: copy.serverUnverified,
        409: copy.serverUnavailable,
        422: copy.serverMismatch,
      } as Record<number, string>)[result.status] ?? copy.requestFailed
    : null;

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-3" disabled={busy}>
        <p className="text-sm text-[var(--text-secondary)]">{copy.mt5ReadOnly}</p>
        <FormField label={t.monitorBootstrap.broker} htmlFor={`${id}-broker`}>
          <select id={`${id}-broker`} value={broker}
            className="h-[var(--control-md)] w-full rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] px-2 text-sm"
            onChange={(event) => { setBroker(event.target.value); setEntered(""); setCheck(undefined); clearError(); }}>
            {brokers.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </FormField>
        <FormField label={copy.environment}>
          <SegmentedControl<AccountMode>
            aria-label={copy.environment}
            value={mode}
            onChange={(value) => { setMode(value); setEntered(""); setCheck(undefined); clearError(); }}
            items={[{ id: "DEMO", label: "DEMO" }, { id: "REAL", label: "REAL" }]}
          />
        </FormField>
        <FormField label={t.monitorBootstrap.server} htmlFor={`${id}-server`}>
          <TerminalInput id={`${id}-server`} list={`${id}-servers`} value={entered} maxLength={128}
            placeholder={copy.chooseServer} spellCheck={false} autoComplete="off" required
            onChange={(event) => { setEntered(event.target.value); setCheck(undefined); clearError(); }} />
          <datalist id={`${id}-servers`}>
            {servers.flatMap((entry) => [entry.server, ...entry.aliases]).map((server) =>
              <option key={server} value={server} />,
            )}
          </datalist>
        </FormField>
        {checking && <p role="status">{copy.checkingServer}</p>}
        {selected && <p role="status">{selected.server} · {selected.company}</p>}
        {lookupError && <p role="alert" className="text-sm text-[var(--color-loss)]">{lookupError}</p>}
        <FormField label={copy.login} htmlFor={`${id}-login`}>
          <TerminalInput id={`${id}-login`} name="login" inputMode="numeric" pattern="[1-9][0-9]{0,19}" required />
        </FormField>
        <InvestorPassword id={`${id}-password`} />
        <FormField label={copy.accountName} htmlFor={`${id}-name`}>
          <TerminalInput id={`${id}-name`} name="name" maxLength={120} />
        </FormField>
        {error && <p role="alert" className="text-sm text-[var(--color-loss)]">{error}</p>}
        <TerminalButton type="submit" variant="primary" loading={busy} disabled={!selected?.admitted}>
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
    ["MASTER", "IDENTITY_MISMATCH", "ERROR", "AUTHORIZATION_REJECTED", "PROTOCOL_ERROR", "INTEGRITY_FAILURE"].includes(status);
  const warning = [
    "STALE", "WAITING_CAPACITY", "DISCONNECTED", "INVESTOR_ACCESS_UNVERIFIED",
    "FINANCIAL_DATA_UNAVAILABLE", "LEASE_HELD", "LEASE_EXPIRED", "CREDENTIAL_UNAVAILABLE",
    "BACKEND_UNAVAILABLE", "BROKER_DISCONNECTED", "BROKER_TIMEOUT", "DIRECTORY_UNAVAILABLE",
  ].includes(status);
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
  "start",
  "stop",
  "reconnect",
  "resync",
  "rotate",
  "disconnect",
  "delete",
  "prefer-monitor",
  "prefer-bridge",
]);

type NativeHistorySample = {
  requested_from: number;
  requested_until: number;
  deals: number | null;
  orders: number | null;
  statistics?: {
    capture_ms: number;
    deal_type_counts: [number, number][];
    other_deal_types: number;
  } | null;
};

type NativeReport = {
  state: string;
  expected_mode: AccountMode;
  lease_active: boolean;
  broker_connected?: boolean;
  investor_mode?: boolean;
  financial_admission_approved?: boolean;
  directory_approved: boolean;
  investor_verified: boolean;
  financial_snapshot_current: boolean;
  sample: {
    observed_at_ms: number;
    server_build: number;
    broker_mode: AccountMode | "UNKNOWN";
    identity_consistent: boolean;
    investor_marker: boolean;
    permission_flags: number;
    record_bytes: number;
    extension_bytes: number;
    currency: string;
    currency_digits: number;
    position_reply_bytes: number | null;
    history_reply_bytes: number | null;
    account_rtt_ms: number;
    positions: number | null;
    orders: number | null;
    reconnects: number;
    authentication_failures: number;
    captures: number;
    history: NativeHistorySample | null;
    nonempty_history?: NativeHistorySample | null;
    verification_source?: "INDEPENDENT_SOURCE_UNCONFIGURED" | "INDEPENDENT_SOURCE_CONFIGURED" | "WSS_SESSION_TRUST" | null;
    financial_issue?: "MARGIN_RULES_UNVERIFIED" | "SYMBOL_UNVERIFIED" | "OPEN_COMMISSION_UNVERIFIED"
      | "FINANCIAL_QUOTE_UNAVAILABLE" | "CURRENCY_CONVERSION_UNAVAILABLE" | null;
    commands: [number, number, number, number, number, number][];
  } | null;
};

function MonitorHistorySample({ label, sample }: { label: string; sample: NativeHistorySample }) {
  const { t } = useI18n();
  const stats = sample.statistics;
  const types = stats?.deal_type_counts.map(([code, count]) => `${code} × ${count}`) ?? [];
  if (stats && stats.other_deal_types > 0) {
    types.push(`${t.monitorNativeReport.otherDealTypes} × ${stats.other_deal_types}`);
  }
  return (
    <>
      <div>
        <dt>{label}</dt>
        <dd>
          <MonitorTime ms={sample.requested_from * 1_000} /> – <MonitorTime ms={sample.requested_until * 1_000} />
        </dd>
        <dd>
          {sample.deals ?? MISSING_VALUE} / {sample.orders ?? MISSING_VALUE}
          {stats && <> · {stats.capture_ms} {t.monitorNativeReport.milliseconds}</>}
        </dd>
      </div>
      {types.length > 0 && (
        <div>
          <dt>{t.monitorNativeReport.dealTypes}</dt>
          <dd>{types.join(" · ")}</dd>
        </div>
      )}
    </>
  );
}

function MonitorNativeReport({ id }: { id: string }) {
  const { t } = useI18n();
  const copy = t.monitorNativeReport;
  const [report, setReport] = useState<NativeReport>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const refresh = useCallback(async (silent = false) => {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    if (!silent) setPending(true);
    setError(false);
    try {
      const response = await apiRequestRaw(`${monitoringPath}/${id}/native-report`, { signal: request.signal });
      if (!response.ok) throw new Error("Native report unavailable");
      const data = (await response.json()) as NativeReport;
      if (!request.signal.aborted) setReport(data);
    } catch {
      if (!request.signal.aborted) {
        setReport(undefined);
        setError(true);
      }
    } finally {
      if (controller.current === request) controller.current = null;
      if (!request.signal.aborted) setPending(false);
    }
  }, [id]);

  useEffect(() => {
    void refresh(true);
    const timer = window.setInterval(() => { void refresh(true); }, 6000);
    return () => {
      window.clearInterval(timer);
      controller.current?.abort();
      controller.current = null;
    };
  }, [refresh]);

  async function download() {
    try {
      await exportFile(JSON.stringify(report, null, 2), "native-gateway-report.json", "application/json");
    } catch {
      setError(true);
    }
  }

  const sample = report?.sample;
  const nonempty = sample?.nonempty_history;
  const showNonempty = nonempty && (
    nonempty.requested_from !== sample?.history?.requested_from ||
    nonempty.requested_until !== sample?.history?.requested_until ||
    nonempty.deals !== sample?.history?.deals || nonempty.orders !== sample?.history?.orders
  );
  const recorded = (value: boolean) => value ? copy.observed : t.monitorDirectory.unverified;
  return (
    <section aria-label={copy.title} className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-2">
      <div className="flex flex-wrap gap-1.5">
        <TerminalButton size="sm" variant="secondary" loading={pending} onClick={() => void refresh()}>
          {copy.title}
        </TerminalButton>
        {report && <TerminalButton size="sm" variant="secondary" onClick={() => void download()}>{copy.export}</TerminalButton>}
      </div>
      {error && <p role="alert" className="text-[var(--color-loss)]">{t.monitorDirectory.requestFailed}</p>}
      {report && (
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 [&_dt]:text-[var(--text-secondary)]">
          <div><dt>{copy.lease}</dt><dd>{report.lease_active ? copy.active : MISSING_VALUE}</dd></div>
          <div><dt>{copy.directory}</dt><dd>{report.directory_approved ? t.monitorDirectory.verified : t.monitorDirectory.unverified}</dd></div>
          <div><dt>{copy.connected}</dt><dd>{report.broker_connected ? copy.active : MISSING_VALUE}</dd></div>
          <div><dt>{copy.investorMode}</dt><dd>{report.investor_mode ? t.monitorDirectory.verified : t.monitorDirectory.unverified}</dd></div>
          <div><dt>{t.monitorDirectory.financialAdmission}</dt><dd>{report.financial_admission_approved
            ? t.monitorDirectory.verified
            : report.investor_mode ? t.monitorDirectory.awaitingReconciliation : MISSING_VALUE}</dd></div>
          <div><dt>{copy.financial}</dt><dd>{report.financial_snapshot_current
            ? (report.state === "LIVE" ? copy.financialLive : copy.historySync)
            : MISSING_VALUE}</dd></div>
          {sample && <>
            {sample.financial_issue && (
              <div><dt>{copy.financial}</dt><dd>{t.monitorDiagnostics[sample.financial_issue]}</dd></div>
            )}
            {sample.verification_source === "INDEPENDENT_SOURCE_UNCONFIGURED" && !report.investor_verified && (
              <div><dt>{copy.verificationSource}</dt><dd>{copy.verificationSourceMissing}</dd></div>
            )}
            <div><dt>{copy.capture}</dt><dd><MonitorTime ms={sample.observed_at_ms} /> · {sample.captures}</dd></div>
            <div><dt>{copy.identity}</dt><dd>{recorded(sample.identity_consistent)} · {sample.broker_mode === "UNKNOWN" ? MISSING_VALUE : sample.broker_mode}</dd></div>
            <div><dt>{copy.marker}</dt><dd>{recorded(sample.investor_marker)} · 0x{sample.permission_flags.toString(16).toUpperCase()}</dd></div>
            <div><dt>{copy.record}</dt><dd>{sample.record_bytes} B · {sample.extension_bytes} B</dd></div>
            <div><dt>{copy.broker}</dt><dd>{sample.server_build} · {sample.account_rtt_ms} ms</dd></div>
            <div><dt>{t.monitorDirectory.currency}</dt><dd>{sample.currency} · {sample.currency_digits}</dd></div>
            <div><dt>{copy.positionsOrders}</dt><dd>{sample.positions ?? MISSING_VALUE} / {sample.orders ?? MISSING_VALUE}</dd></div>
            <div><dt>{copy.reconnects}</dt><dd>{sample.reconnects} / {sample.authentication_failures}</dd></div>
            <div>
              <dt>{copy.protocol}</dt><dd>{sample.commands.map(([command]) => command).join(", ") || MISSING_VALUE}</dd>
              {sample.position_reply_bytes != null && <dd>CMD 4 · {sample.position_reply_bytes} B</dd>}
              {sample.history_reply_bytes != null && <dd>CMD 5 · {sample.history_reply_bytes} B</dd>}
            </div>
            {sample.history && <MonitorHistorySample label={copy.historySample} sample={sample.history} />}
            {showNonempty && <MonitorHistorySample label={copy.nonemptyHistorySample} sample={nonempty} />}
          </>}
        </dl>
      )}
      {report && !sample && <p role="status">{copy.noSample}</p>}
    </section>
  );
}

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
        variant={id === "disconnect" || id === "delete" ? "destructive" : "secondary"}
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
      {isAdmin && connection.gateway_owner === "NATIVE" && connection.desired === "RUNNING" && (
        <>
          <MonitorHistoryExport key={`history-${connection.id}`} id={connection.id} />
          <MonitorNativeReport key={connection.id} id={connection.id} />
        </>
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
                if (currentAction === "rotate") void perform(currentAction, event.currentTarget);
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
                  type={currentAction === "rotate" ? "submit" : "button"}
                  onClick={currentAction === "rotate" ? undefined : () => void perform(currentAction)}
                  loading={busy}
                  variant={currentAction === "disconnect" || currentAction === "delete" ? "destructive" : "primary"}
                >
                  {t.monitorActions[currentAction]}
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
