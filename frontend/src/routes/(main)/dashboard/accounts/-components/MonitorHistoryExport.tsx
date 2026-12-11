import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { FormField, TerminalButton, TerminalInput } from "@/design-system";
import { apiRequestRaw } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { exportFile } from "@/lib/export-file";

import { monitoringPath } from "./monitor-directory";
import { completedHistoryRange, firstHistoryExportDay, historyExportBounds } from "./monitor-history-dates";
import type { Comparison, readStatementEvidence } from "./mt5-statement";

const maxBytes = 2 * 1024 * 1024;
const maxStatementBytes = 16 * 1024 * 1024;

export function MonitorHistoryExport({ id }: { id: string }) {
  const { t } = useI18n();
  const copy = t.monitorHistoryExport;
  const field = useId();
  const statement = useId();
  const throughField = useId();
  const referenceField = useId();
  const controller = useRef<AbortController | null>(null);
  const comparisonVersion = useRef(0);
  const [day, setDay] = useState("");
  const [through, setThrough] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<string>();
  const [comparison, setComparison] = useState<Comparison>();
  const [resultJob, setResultJob] = useState("");
  const [evidence, setEvidence] = useState<Awaited<ReturnType<typeof readStatementEvidence>>>();
  const [reference, setReference] = useState<File>();
  const [admission, setAdmission] = useState<{ state: string; reason?: string; method?: "TRUSTED_DEMO" }>();
  const [submitting, setSubmitting] = useState(false);
  const path = `${monitoringPath}/${id}/history-export`;
  const admissionPath = `${monitoringPath}/${id}/wss-admission`;
  const { latest, maxThrough, valid } = historyExportBounds(day, through);
  const watching = admission?.state === "PENDING";
  useEffect(() => {
    const active = new AbortController();
    async function refresh() {
      const response = await apiRequestRaw(admissionPath, { signal: active.signal, cache: "no-store" });
      if (response.ok && !active.signal.aborted) setAdmission(await response.json());
    }
    void refresh().catch(() => {});
    const timer = watching ? setInterval(() => { void refresh().catch(() => {}); }, 3500) : undefined;
    return () => { active.abort(); clearInterval(timer); };
  }, [admissionPath, watching]);
  useEffect(() => () => controller.current?.abort(), []);

  function clearComparison() {
    comparisonVersion.current++;
    setResult(undefined);
    setResultJob("");
    setEvidence(undefined);
    setReference(undefined);
    setComparison(undefined);
    setFailure("");
  }

  async function request(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controller.current) return;
    if (!historyExportBounds(day, through).valid) {
      setFailure(copy.invalidRange);
      return;
    }
    const active = new AbortController();
    controller.current = active;
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(160_000)]);
    setPending(true);
    clearComparison();
    try {
      const response = await apiRequestRaw(path, {
        method: "POST", body: JSON.stringify({ day, through: through || undefined }), signal,
      });
      if (response.status === 409) {
        setFailure(copy.sessionRequired);
        return;
      }
      if (response.status !== 202) throw new Error("History request failed");
      const { job } = (await response.json()) as { job: string };
      for (;;) {
        const ready = await apiRequestRaw(`${path}/${encodeURIComponent(job)}`, { signal, cache: "no-store" });
        if (ready.status === 200) {
          const raw = await ready.text();
          if (raw.length > maxBytes || signal.aborted) throw new Error("Invalid export");
          setResult(raw);
          setResultJob(job);
          return;
        }
        if (ready.status !== 202) throw new Error("History result expired");
        await new Promise<void>((resolve) => setTimeout(resolve, 2500));
      }
    } catch {
      if (!active.signal.aborted) setFailure(copy.failed);
    } finally {
      controller.current = null;
      if (!active.signal.aborted) setPending(false);
    }
  }

  async function download() {
    if (!result) return;
    try {
      await exportFile(result, `mt5-history-${day}.json`, "application/json");
    } catch {
      setFailure(copy.failed);
    }
  }

  async function reconcile(file?: File) {
    if (!result || !file) return;
    const version = ++comparisonVersion.current;
    setComparison(undefined);
    setEvidence(undefined);
    setFailure("");
    try {
      if (file.size > maxStatementBytes) throw new Error("Statement too large");
      const { compareStatement, readStatementEvidence } = await import("./mt5-statement");
      if (/\.json$/i.test(file.name)) {
        const next = await compareStatement(result, file);
        if (version === comparisonVersion.current) setComparison(next);
      } else {
        const next = await readStatementEvidence(JSON.parse(result), file);
        if (version === comparisonVersion.current) {
          setComparison(next.comparison);
          setEvidence(next);
        }
      }
    } catch {
      if (version === comparisonVersion.current) setFailure(copy.invalidStatement);
    }
  }

  async function requestAdmission() {
    if (!evidence || !reference || !resultJob || submitting) return;
    setSubmitting(true);
    setFailure("");
    try {
      const response = await apiRequestRaw(admissionPath, {
        method: "POST",
        body: JSON.stringify({
          job: resultJob, ...evidence.identity, deals: evidence.deals, reference: JSON.parse(await reference.text()),
        }),
      });
      if (response.status === 202) {
        setAdmission({ state: "PENDING" });
        setReference(undefined);
        return;
      }
      const detail = (await response.json()).detail;
      setFailure(typeof detail === "string" ? detail : copy.admissionFailed);
    } catch {
      setFailure(copy.admissionFailed);
    } finally {
      setSubmitting(false);
    }
  }

  const candidate = evidence && evidence.deals.length > 0 && !(
    evidence.comparison.missing || evidence.comparison.extra || evidence.comparison.mismatches
  );
  const trustedDemo = admission?.method === "TRUSTED_DEMO";
  const canSubmit = admission && !trustedDemo && !["DISABLED", "PENDING"].includes(admission.state);

  return (
    <section aria-label={copy.title} className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-2">
      <div className="flex flex-wrap gap-2">
        {([[1, copy.yesterday], [7, copy.last7Days], [30, copy.last30Days]] as const).map(([days, label]) => (
          <TerminalButton key={days} type="button" size="sm" variant="secondary" disabled={pending}
            onClick={() => {
              const range = completedHistoryRange(days);
              setDay(range.day);
              setThrough(range.through);
              clearComparison();
            }}
          >{label}</TerminalButton>
        ))}
      </div>
      <form onSubmit={request} className="flex flex-wrap items-end gap-2">
        <FormField label={copy.day} htmlFor={field}>
          <TerminalInput id={field} type="date" value={day} min={firstHistoryExportDay} max={latest} required disabled={pending}
            onChange={(event) => {
              const next = event.target.value;
              setDay(next);
              if (!historyExportBounds(next, through).valid) setThrough("");
              clearComparison();
            }}
          />
        </FormField>
        <FormField label={copy.through} htmlFor={throughField}>
          <TerminalInput id={throughField} type="date" min={day || firstHistoryExportDay} max={maxThrough}
            value={through} disabled={pending}
            onChange={(event) => { setThrough(event.target.value); clearComparison(); }}
          />
        </FormField>
        <TerminalButton type="submit" size="sm" variant="secondary" disabled={!valid || pending}>{copy.request}</TerminalButton>
      </form>
      {day && !valid && !failure && <p role="status" className="text-xs text-[var(--text-secondary)]">{copy.invalidRange}</p>}
      {pending && <p role="status" className="text-xs text-[var(--text-secondary)]">{copy.pending}</p>}
      {result && (
        <>
          <TerminalButton type="button" size="sm" variant="secondary" className="self-start" onClick={download}>
            {copy.download}
          </TerminalButton>
          <FormField label={copy.statement} htmlFor={statement}>
            <TerminalInput id={statement} type="file" accept=".html,.htm,.xml,.xls,.xlsx,.json"
              onChange={(event) => {
                void reconcile(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
          </FormField>
        </>
      )}
      {comparison && (
        <dl className="grid grid-cols-2 gap-2 text-xs" aria-live="polite">
          {(["matched", "missing", "extra", "mismatches", "incomplete"] as const).map((key) => (
            <div key={key}><dt>{copy[key]}</dt><dd className="financial-number">{comparison[key]}</dd></div>
          ))}
        </dl>
      )}
      {admission && admission.state !== "DISABLED" && (
        <p role="status" className="text-xs text-[var(--text-secondary)]">
          {copy.admission} · {copy.admissionStates[admission.state as keyof typeof copy.admissionStates] ?? admission.state}
          {trustedDemo && <> · {copy.trustedDemo}</>}
          {admission.reason && <> · {admission.reason}</>}
        </p>
      )}
      {canSubmit && candidate && (
        <>
          <FormField label={copy.reference} htmlFor={referenceField}>
            <TerminalInput id={referenceField} type="file" accept=".json" disabled={submitting}
              onChange={(event) => {
                const file = event.target.files?.[0];
                setReference(file && file.size <= maxBytes ? file : undefined);
              }}
            />
          </FormField>
          <TerminalButton type="button" size="sm" variant="secondary" className="self-start"
            disabled={!reference || submitting} onClick={() => { void requestAdmission(); }}>
            {admission.state === "APPROVED" ? copy.renewAdmission : copy.requestAdmission}
          </TerminalButton>
        </>
      )}
      {failure && <p role="alert" className="text-xs text-[var(--color-loss)]">{failure}</p>}
    </section>
  );
}
