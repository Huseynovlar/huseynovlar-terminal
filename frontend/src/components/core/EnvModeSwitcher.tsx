import { useEffect } from "react";

import { type EnvMode, useTerminalStore } from "@/framework/terminal-store";

export function DemoBadge({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-[2px] border border-[var(--accent-amber)]/60 bg-[var(--accent-amber)]/15 px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase tracking-wider text-[var(--accent-amber)] ${className}`}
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
 * Institutional LIVE | DEMO | ALL environment switcher (Section 10.3).
 * Syncs with URL `?env=live|demo|all` and global store so virtual demo money never mixes with real capital.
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
    <div
      className={`inline-flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 ${className}`}
      role="group"
      aria-label="Среда счетов"
    >
      {(
        [
          { id: "live", label: "Реальные" },
          { id: "demo", label: "Демо" },
          { id: "all", label: "Все" },
        ] as const
      ).map((opt) => {
        const active = current === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            onClick={() => handleSelect(opt.id)}
            className={`rounded-[2px] px-2 py-0.5 font-sans text-[11px] font-medium transition-colors ${
              active
                ? opt.id === "demo"
                  ? "bg-[var(--accent-amber)]/20 text-[var(--accent-amber)] ring-1 ring-[var(--accent-amber)]/50"
                  : "bg-[var(--bg-panel)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
