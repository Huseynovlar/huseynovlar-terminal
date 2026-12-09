import { useEffect } from "react";

import { SegmentedControl } from "@/design-system/primitives/PageTabs";
import { type EnvMode, useTerminalStore } from "@/framework/terminal-store";

export function DemoBadge({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-[2px] border border-[var(--color-warning)]/60 bg-[var(--color-warning)]/15 px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase tracking-wider text-[var(--color-warning)] ${className}`}
    >
      ДЕМО
    </span>
  );
}

interface EnvModeSwitcherProps {
  value?: EnvMode;
  onChange?: (mode: EnvMode) => void;
  className?: string;
}

/**
 * Institutional LIVE | DEMO | ALL environment switcher (MD v1.4 §1.1).
 * Uses normative 32px `<SegmentedControl size="sm" />` with `--bg-toolbar` track and blue/white active state.
 */
export function EnvModeSwitcher({ value, onChange, className = "" }: EnvModeSwitcherProps) {
  const storeEnv = useTerminalStore((s) => s.envMode);
  const setStoreEnv = useTerminalStore((s) => s.setEnvMode);
  const current: EnvMode = value ?? storeEnv;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const urlEnv = params.get("env");
    if ((urlEnv === "live" || urlEnv === "demo" || urlEnv === "all") && urlEnv !== current) {
      setStoreEnv(urlEnv);
      onChange?.(urlEnv);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSelect = (mode: EnvMode) => {
    setStoreEnv(mode);
    onChange?.(mode);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("env", mode);
      window.history.replaceState({}, "", url.toString());
    }
  };

  return (
    <SegmentedControl<EnvMode>
      size="sm"
      value={current}
      onChange={handleSelect}
      aria-label="Среда счетов"
      className={className}
      items={[
        { id: "live", label: "Реальные" },
        { id: "demo", label: "Демо" },
        { id: "all", label: "Все" },
      ]}
    />
  );
}
