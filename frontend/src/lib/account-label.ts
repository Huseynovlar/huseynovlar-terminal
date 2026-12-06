export interface AccountLike {
  name?: string | null;
  account_name?: string | null;
  mt5_login?: string | number | null;
  account_login?: string | number | null;
  login?: string | number | null;
  broker_name?: string | null;
  profile_name?: string | null;
  broker?: string | null;
  provider?: string | null;
  exchange?: string | null;
  display_label?: string | null;
  account_display?: string | null;
  id?: string | null;
}

/**
 * Unified account display format: `name (Broker)` (e.g., `Gold Cent (Exness)`).
 * Falls back to `#login (Broker)` only when no custom account name is set.
 * Avoids duplicating broker name if already present in parentheses.
 */
export function formatAccountLabel(
  account: AccountLike | null | undefined,
  brokerFallback?: string | null,
): string {
  if (!account) return brokerFallback ? `(${brokerFallback})` : "—";

  const rawName = (account.name ?? account.account_name ?? "").trim();
  const rawLogin = String(account.mt5_login ?? account.account_login ?? account.login ?? "")
    .trim()
    .replace(/^#/, "");

  const useName = Boolean(rawName) && rawName !== rawLogin && rawName !== `#${rawLogin}`;
  const baseName = useName
    ? rawName
    : rawLogin
      ? `#${rawLogin}`
      : account.id
        ? `#${String(account.id).slice(0, 8)}`
        : "Счёт";

  const broker = (
    account.broker_name ??
    account.profile_name ??
    account.broker ??
    account.provider ??
    account.exchange ??
    brokerFallback ??
    ""
  ).trim();

  if (!broker) return baseName;
  const escaped = broker.toLowerCase();
  if (baseName.toLowerCase().includes(`(${escaped})`)) return baseName;
  return `${baseName} (${broker})`;
}

/** Alias kept for existing callers across the frontend. */
export const formatAccountWithBroker = formatAccountLabel;
