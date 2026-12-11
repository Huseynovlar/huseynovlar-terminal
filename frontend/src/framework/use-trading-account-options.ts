import { useEffect, useState } from "react";

import { apiRequest } from "@/framework/api-client";
import { type EnvMode } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";

interface TradingAccountOption {
  id: string;
  name: string;
  mt5_login: string;
  broker_name?: string;
  display_label?: string;
  ledger_enabled?: boolean;
}

export function useTradingAccountOptions(env: EnvMode) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ env: EnvMode; accounts: TradingAccountOption[] }>();

  useLiveEvents(["welcome", "entity.changed"], (event) => {
    if (event.type === "welcome" || (event.domain ?? event.data?.domain) === "account") {
      setVersion((previous) => previous + 1);
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    apiRequest<TradingAccountOption[]>(`/accounts?env=${encodeURIComponent(env)}`, { signal: controller.signal })
      .then((accounts) => {
        if (!controller.signal.aborted) setResult({ env, accounts: Array.isArray(accounts) ? accounts : [] });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [env, version]);

  return result?.env === env ? result.accounts : [];
}
