import { useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { CheckCircle2, Monitor, RefreshCw } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { PageHeader } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import { checkDesktopUpdate, isTauriDesktop } from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/_terminal/settings/about")({
  component: AboutAppPage,
});

type ChangelogLang = "ru" | "en" | "az";

const CHANGELOG: Record<ChangelogLang, Array<{ version: string; date: string; items: string[] }>> = {
  ru: [
    {
      version: `v${APP_CONFIG.version}`,
      date: "2026",
      items: [
        "Единая библиотека DRY-компонентов (TerminalModal, DropSelect, TwoFactorChallenge, DataTable с Bulk Action Bar и Column Manager, TerminalSkeleton).",
        "Шрифты IBM Plex Sans + IBM Plex Mono (tabular-nums) и полная синхронизация Dark ↔ Light тем.",
        "Обновлённый Command Bar (⌘K / /) с полным словарём команд и интерактивной шпаргалкой (?)",
        "Чистые корневые маршруты без префикса /dashboard/, закладки экранов (+) в Header и единый Центр алертов (/alerts).",
        "Настраиваемая бегущая строка (Ticker Tape), 12-колоночный конструктор виджетов Dashboard и Zero-Reload синхронизация.",
      ],
    },
  ],
  en: [
    {
      version: `v${APP_CONFIG.version}`,
      date: "2026",
      items: [
        "Unified DRY core library (TerminalModal, DropSelect, TwoFactorChallenge, DataTable with Bulk Action Bar & Column Manager, TerminalSkeleton).",
        "IBM Plex Sans + IBM Plex Mono (tabular-nums) typography and full Dark ↔ Light theme synchronization.",
        "Upgraded Command Bar (⌘K / /) with full command dictionary and interactive cheatsheet (?).",
        "Clean root routes without /dashboard/ prefix, Header Screen Bookmarks (+), and unified Alerts Center (/alerts).",
        "Configurable Ticker Tape, 12-column Dashboard widget builder, and Zero-Reload synchronization.",
      ],
    },
  ],
  az: [
    {
      version: `v${APP_CONFIG.version}`,
      date: "2026",
      items: [
        "Vahid DRY komponent kitabxanası (TerminalModal, DropSelect, TwoFactorChallenge, DataTable, TerminalSkeleton).",
        "IBM Plex Sans + IBM Plex Mono (tabular-nums) şriftləri və tam Dark ↔ Light tema sinxronizasiyası.",
        "Tam əmr lüğəti və interaktiv (?) bələdçisi ilə yenilənmiş Command Bar (⌘K / /).",
        "/dashboard/ prefiksi olmadan təmiz kök marşrutlar, Header əlfəcinləri (+) və vahid Siqnallar Mərkəzi (/alerts).",
        "Tənzimlənən Ticker Tape, 12 sütunlu Dashboard vidcet konstruktoru və Zero-Reload sinxronizasiya.",
      ],
    },
  ],
};

function AboutAppPage() {
  const isDesktop = isTauriDesktop();
  const [lang, setLang] = useState<ChangelogLang>("ru");
  const [checking, setChecking] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<string | null>(null);

  const handleCheckUpdate = async () => {
    setChecking(true);
    setUpdateStatus(null);
    try {
      const info = await checkDesktopUpdate();
      if (info) {
        setUpdateStatus(`Доступна версия v${info.version}`);
        notify.info("Доступно обновление", `v${info.version}`);
      } else {
        setUpdateStatus(`Установлена актуальная версия v${APP_CONFIG.version}`);
        notify.success("Обновлений нет", `Версия v${APP_CONFIG.version} актуальна`);
      }
    } catch (err) {
      setUpdateStatus("Не удалось проверить обновления");
      notify.error("Ошибка проверки", err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-3">
      <PageHeader showBack backTo="/settings" title="О приложении" badge={`v${APP_CONFIG.version}`} />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-5">
          <div className="flex items-center gap-3">
            <div className="flex size-12 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
              <AppLogo className="size-7" />
            </div>
            <div>
              <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">{APP_CONFIG.name}</h2>
              <p className="text-[12px] text-[var(--text-muted)]">© 2026 Haji Huseynov</p>
            </div>
          </div>

          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-muted)]">Версия</span>
              <span className="font-mono font-semibold text-[var(--text-primary)]">v{APP_CONFIG.version}</span>
            </div>
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-muted)]">Тип клиента</span>
              <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                <Monitor className="size-3.5 text-[var(--accent-blue)]" />
                {isDesktop ? "Desktop App (Tauri v2)" : "Web"}
              </span>
            </div>
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-muted)]">Домен</span>
              <span className="font-mono text-[var(--text-secondary)]">{APP_CONFIG.domain}</span>
            </div>
          </div>

          {isDesktop ? (
            <div className="space-y-2 pt-1">
              <button
                type="button"
                disabled={checking}
                onClick={() => void handleCheckUpdate()}
                className="ht-pressable inline-flex h-8 w-full items-center justify-center gap-2 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
              >
                <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
                <span>{checking ? "Проверка обновлений…" : "Проверить обновления"}</span>
              </button>
              {updateStatus ? (
                <div className="flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                  <CheckCircle2 className="size-3.5 text-[var(--bull)]" />
                  <span>{updateStatus}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-7">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
            <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
              История изменений (Changelog)
            </h3>
            <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)]">
              {(["ru", "en", "az"] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  onClick={() => setLang(l)}
                  className={`px-2.5 py-1 font-mono text-[10px] font-semibold uppercase ${
                    lang === l
                      ? "bg-[var(--accent-blue)] text-white"
                      : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            {CHANGELOG[lang].map((entry) => (
              <div
                key={entry.version}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-mono text-[12px] font-semibold text-[var(--accent-blue)]">
                    {entry.version}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">{entry.date}</span>
                </div>
                <ul className="list-disc space-y-1.5 pl-4 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                  {entry.items.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
