const moneyFields = ["profit", "commission", "swap", "fee"] as const;
const maxDeals = 16_000;
const ticketPattern = /^[1-9][0-9]{0,18}$/;
const decimalPattern = /^-?[0-9]{1,26}(\.[0-9]{1,324})?$/;
const sheetNamespace = "urn:schemas-microsoft-com:office:spreadsheet";

type MoneyField = (typeof moneyFields)[number];
type Deal = Partial<Record<MoneyField, string>> & { ticket: string; time_msc?: number };
type WindowIdentity = { login: string; server: string; currency: string; day_utc: string; from: number; until: number };
type GatewayExport = WindowIdentity & { deals: unknown };

export type Comparison = { matched: number; missing: number; extra: number; mismatches: number; incomplete: number };

const headers = {
  ticket: ["deal", "сделка"],
  time: ["time", "время"],
  profit: ["profit", "прибыль"],
  commission: ["commission", "комиссия"],
  fee: ["fee", "сбор"],
  swap: ["swap", "своп"],
};

function label(value = "") {
  return value.trim().toLowerCase().replace(/:$/, "").trim();
}

function decodeFile(bytes: ArrayBuffer) {
  const prefix = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 2));
  const encoding = prefix[0] === 0xff || prefix[1] === 0 ? "utf-16le" :
    prefix[0] === 0xfe || prefix[0] === 0 ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

function readRows(bytes: ArrayBuffer): string[][] {
  const text = decodeFile(bytes);
  if (/^\s*(?:<\?xml\b|<Workbook[\s>]|<\?mso-application\b)/i.test(text)) {
    if (/<!\s*(?:doctype|entity)\b/i.test(text)) throw new Error("Unsupported XML declaration");
    const book = new DOMParser().parseFromString(text, "application/xml");
    if (book.documentElement.localName !== "Workbook" || book.documentElement.namespaceURI !== sheetNamespace) {
      throw new Error("Expected an MT5 SpreadsheetML report");
    }
    return Array.from(book.getElementsByTagNameNS(sheetNamespace, "Row"), (row) => {
      const values: string[] = [];
      for (const cell of Array.from(row.children)) {
        if (cell.localName !== "Cell" || cell.namespaceURI !== sheetNamespace) continue;
        const index = Number(cell.getAttributeNS(sheetNamespace, "Index") ?? values.length + 1);
        if (!Number.isInteger(index) || index <= values.length || index > 64) throw new Error("Invalid cell index");
        while (values.length < index - 1) values.push("");
        values.push(cell.getElementsByTagNameNS(sheetNamespace, "Data")[0]?.textContent?.trim() ?? "");
        const merged = Number(cell.getAttributeNS(sheetNamespace, "MergeAcross") ?? 0);
        if (!Number.isInteger(merged) || merged < 0 || values.length + merged > 64) throw new Error("Invalid cell span");
        for (let i = 0; i < merged; i++) values.push("");
      }
      return values;
    });
  }
  if (!/^\s*(?:<!doctype\s+html\b|<html[\s>])/i.test(text)) throw new Error("Expected an MT5 HTML report");
  // HTML template content is inert. The imported document never enters the page.
  const template = document.createElement("template");
  template.innerHTML = text;
  return Array.from(template.content.querySelectorAll("tr"), (row) =>
    Array.from(row.cells, (cell) => cell.textContent?.trim() ?? ""));
}

function numberText(value: string) {
  const clean = value.replace(/^\u2212/, "-");
  // Grouped spaces and a decimal comma are common in MT5 reports. Require
  // complete thousands groups before removing whitespace.
  if (!/^-?(?:[0-9]+|[0-9]{1,3}(?:[ \u00a0\u202f][0-9]{3})+)(?:[.,][0-9]+)?$/.test(clean)) {
    throw new Error("Invalid statement amount");
  }
  const normalized = clean.replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
  if (!decimalPattern.test(normalized)) throw new Error("Statement amount out of range");
  return normalized;
}

function dealTime(value: string) {
  const match = /^(\d{4})[.-](\d{2})[.-](\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Error("Expected an Exness deal timestamp");
  const [, year, month, day, hour, minute, second] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const timestamp = Date.parse(`${iso}Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 19) !== iso) {
    throw new Error("Invalid deal timestamp");
  }
  return timestamp;
}

export function readMt5Deals(rows: string[][], scope: WindowIdentity): Deal[] {
  const section = rows.findIndex((row) => ["deals", "сделки"].includes(label(row[0])) && !row.slice(1).some(Boolean));
  if (section < 0 || rows.length > 100_000) throw new Error("Missing MT5 Deals section");
  const account = rows.slice(0, section).filter((row) => ["account", "счёт", "счет"].includes(label(row[0])));
  const match = account.length === 1 && /^(\d+)\s*\(([^()]*)\)$/.exec(account[0].slice(1).find(Boolean) ?? "");
  const attributes = match ? match[2].split(",").map((value) => value.trim()) : [];
  if (!match || match[1] !== scope.login || attributes[0] !== scope.currency || !attributes.slice(1).includes(scope.server)) {
    throw new Error("Statement account differs");
  }

  const heading = rows.slice(section + 1).findIndex((row) => row.some(Boolean));
  if (heading < 0) throw new Error("Missing deal columns");
  const header = rows[section + heading + 1].map(label);
  const columns = Object.fromEntries(Object.entries(headers).map(([key, names]) => [key,
    header.reduce((found, name, index) => names.includes(name) ? (found === -1 ? index : -2) : found, -1),
  ]));
  if (["time", "ticket", "profit", "commission", "swap"].some((key) => columns[key] < 0) || columns.fee === -2) {
    throw new Error("Unexpected MT5 Deals columns");
  }

  const deals: Deal[] = [];
  for (const row of rows.slice(section + heading + 2)) {
    const time = row[columns.time];
    // MT5 closes Deals with a totals row. Later tables may contain dates.
    if (!time || !/^\d{4}[.-]/.test(time)) {
      if (ticketPattern.test(row[columns.ticket] ?? "")) throw new Error("Invalid deal time");
      break;
    }
    const time_msc = dealTime(time);
    const ticket = row[columns.ticket];
    if (!ticketPattern.test(ticket ?? "")) throw new Error("Invalid deal ticket");
    if (time_msc < scope.from * 1000 || time_msc >= scope.until * 1000) continue;
    const deal: Deal = { ticket, time_msc };
    for (const field of moneyFields) {
      const value = row[columns[field]];
      if (value) deal[field] = numberText(value);
    }
    deals.push(deal);
    if (deals.length > maxDeals) throw new Error("Too many deals in the selected window");
  }
  return deals;
}

function normalizedDecimal(text: string) {
  const [whole, fractional = ""] = text.split(".");
  const integer = BigInt(whole);
  const fraction = fractional.replace(/0+$/, "");
  if (!fraction) return integer.toString();
  return `${integer === 0n && text.startsWith("-") ? "-" : ""}${integer}.${fraction}`;
}

function indexDeals(value: unknown, allowMissingAmounts = false) {
  if (!Array.isArray(value) || value.length > maxDeals) throw new Error("Invalid deal list");
  const indexed = new Map<string, Deal>();
  for (const row of value) {
    if (typeof row?.ticket !== "string" || !ticketPattern.test(row.ticket) || indexed.has(row.ticket)) {
      throw new Error("Invalid or duplicate deal ticket");
    }
    for (const field of moneyFields) {
      const value = row[field];
      if (allowMissingAmounts && value === undefined) continue;
      if (typeof value !== "string" || !decimalPattern.test(value)) throw new Error("Invalid deal amount");
    }
    indexed.set(row.ticket, row);
  }
  return indexed;
}

export function compareDeals(observed: unknown, official: unknown, allowMissingAmounts = false): Comparison {
  const captured = indexDeals(observed);
  const expected = indexDeals(official, allowMissingAmounts);
  const result = { matched: 0, missing: 0, extra: 0, mismatches: 0, incomplete: 0 };
  for (const [ticket, entry] of expected) {
    const actual = captured.get(ticket);
    if (!actual) result.missing++;
    else if ((allowMissingAmounts && (actual.time_msc === undefined || entry.time_msc === undefined ||
      Math.trunc(actual.time_msc / 1000) !== entry.time_msc / 1000)) || moneyFields.some((field) => {
      const left = actual[field];
      const right = entry[field];
      return right !== undefined && (left === undefined || normalizedDecimal(left) !== normalizedDecimal(right));
    })) result.mismatches++;
    else if (moneyFields.some((field) => entry[field] === undefined)) result.incomplete++;
    else result.matched++;
  }
  for (const ticket of captured.keys()) {
    if (!expected.has(ticket)) result.extra++;
  }
  return result;
}

export async function compareStatement(exportText: string, file: File) {
  const observed: GatewayExport = JSON.parse(exportText);
  if (!/\.json$/i.test(file.name)) {
    return (await readStatementEvidence(observed, file)).comparison;
  }
  const official = JSON.parse(await file.text());
  for (const key of ["login", "server", "day_utc", "from", "until", "currency"] as const) {
    if (observed[key] !== official?.[key]) throw new Error("Statement identity or interval differs");
  }
  return compareDeals(observed.deals, official.deals);
}

export async function readStatementEvidence(observed: GatewayExport, file: File) {
  const deals = readMt5Deals(readRows(await file.arrayBuffer()), observed);
  const comparison = compareDeals(observed.deals, deals, true);
  return {
    comparison,
    identity: { statement_login: observed.login, statement_server: observed.server, statement_currency: observed.currency },
    deals,
  };
}
