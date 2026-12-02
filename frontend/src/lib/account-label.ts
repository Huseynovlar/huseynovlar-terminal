export interface AccountLike {
  name?: string | null;
  mt5_login?: string | number | null;
  login?: string | number | null;
  broker_name?: string | null;
  profile_name?: string | null;
  broker?: string | null;
  provider?: string | null;
  exchange?: string | null;
  id?: string | null;
}

/**
 * Global institutional account display format: `Счёт #12345 (Exness)`, `Main Spot (Binance)`, `Flex Account (IBKR)`.
 * Avoids duplicating broker name if already present in parentheses.
 */
export function formatAccountWithBroker(
  account: AccountLike | null | undefined,
  brokerFallback?: string | null,
): string {
  if (!account) return brokerFallback ? `Счёт (${brokerFallback})` : "—";

  const rawName = (account.name ?? "").trim();
  const login = account.mt5_login ?? account.login;
  const baseName = rawName || (login ? `Счёт #${login}` : account.id ? `Счёт #${String(account.id).slice(0, 8)}` : "Счёт");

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
