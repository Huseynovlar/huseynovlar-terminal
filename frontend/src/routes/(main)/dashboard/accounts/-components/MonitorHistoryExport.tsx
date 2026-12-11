import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { FormField, TerminalButton, TerminalInput } from "@/design-system";
import { apiRequestRaw } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { exportFile } from "@/lib/export-file";

import { monitoringPath } from "./monitor-directory";

const maxBytes = 2 * 1024 * 1024;
const moneyFields = ["profit", "commission", "swap", "fee"] as const;
type Amounts = Record<(typeof moneyFields)[number], string>;
type Comparison = { matched: number; missing: number; extra: number; mismatches: number };

function normalizeDecimal(text: string) {
  const [whole = "", fraction = ""] = text.split(".");
  const integer = BigInt(whole);
  const trimmed = fraction.replace(/0+$/, "");
  if (!trimmed) return integer.toString();
  return `${integer === 0n && text.startsWith("-") ? "-" : ""}${integer}.${trimmed}`;
}

function indexedDeals(value: unknown) {
  if (!Array.isArray(value) || value.length > 16000) throw new Error("Invalid deal list");
  const indexed = new Map<string, Amounts>();
  for (const row of value) {
    if (typeof row?.ticket !== "string" || !/^[1-9][0-9]{0,18}$/.test(row.ticket) ||
        indexed.has(row.ticket)) {
      throw new Error("Invalid deal ticket");
    }
    for (const field of moneyFields) {
      if (typeof row[field] !== "string" || !/^-?[0-9]{1,26}(\.[0-9]{1,324})?$/.test(row[field])) {
        throw new Error("Invalid deal amount");
      }
    }
    indexed.set(row.ticket, row);
  }
  return indexed;
}

function compareStatement(exportText: string, statementText: string): Comparison {
  const observed = JSON.parse(exportText);
  const official = JSON.parse(statementText);
  for (const key of ["login", "server", "day_utc", "from", "until", "currency"]) {
    if (observed[key] !== official?.[key]) throw new Error("Statement identity or interval differs");
  }
  const captured = indexedDeals(observed.deals);
  const expected = indexedDeals(official.deals);
  const result = { matched: 0, missing: 0, extra: 0, mismatches: 0 };
  for (const [ticket, entry] of expected) {
    const actual = captured.get(ticket);
    if (!actual) result.missing++;
    else if (moneyFields.some((field) => normalizeDecimal(actual[field]) !== normalizeDecimal(entry[field]))) {
      result.mismatches++;
    } else result.matched++;
  }
  for (const ticket of captured.keys()) {
    if (!expected.has(ticket)) result.extra++;
  }
  return result;
}

export function MonitorHistoryExport({ id }: { id: string }) {
  const { t } = useI18n();
  const copy = t.monitorHistoryExport;
  const field = useId();
  const statement = useId();
  const controller = useRef<AbortController | null>(null);
  const comparisonVersion = useRef(0);
  const [day, setDay] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<string>();
  const [comparison, setComparison] = useState<Comparison>();
  const path = `${monitoringPath}/${id}/history-export`;
  useEffect(() => () => controller.current?.abort(), []);

  async function request(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controller.current) return;
    const active = new AbortController();
    controller.current = active;
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(160_000)]);
    comparisonVersion.current++;
    setPending(true);
    setResult(undefined);
    setComparison(undefined);
    setFailure("");
    try {
      const response = await apiRequestRaw(path, { method: "POST", body: JSON.stringify({ day }), signal });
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
    setFailure("");
    try {
      if (file.size > maxBytes) throw new Error("Statement too large");
      const next = compareStatement(result, await file.text());
      if (version === comparisonVersion.current) setComparison(next);
    } catch {
      if (version === comparisonVersion.current) setFailure(copy.invalidStatement);
    }
  }

  return (
    <section aria-label={copy.title} className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-2">
      <form onSubmit={request} className="flex flex-wrap items-end gap-2">
        <FormField label={copy.day} htmlFor={field}>
          <TerminalInput id={field} type="date" value={day} required disabled={pending}
            onChange={(event) => {
              comparisonVersion.current++;
              setDay(event.target.value);
              setResult(undefined);
              setComparison(undefined);
              setFailure("");
            }}
          />
        </FormField>
        <TerminalButton type="submit" size="sm" variant="secondary" disabled={!day || pending}>{copy.request}</TerminalButton>
      </form>
      {pending && <p role="status" className="text-xs text-[var(--text-secondary)]">{copy.pending}</p>}
      {result && (
        <>
          <TerminalButton type="button" size="sm" variant="secondary" className="self-start" onClick={download}>
            {copy.download}
          </TerminalButton>
          <FormField label={copy.statement} htmlFor={statement}>
            <TerminalInput id={statement} type="file" accept="application/json,.json"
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
          {(["matched", "missing", "extra", "mismatches"] as const).map((key) => (
            <div key={key}><dt>{copy[key]}</dt><dd className="financial-number">{comparison[key]}</dd></div>
          ))}
        </dl>
      )}
      {failure && <p role="alert" className="text-xs text-[var(--color-loss)]">{failure}</p>}
    </section>
  );
}
