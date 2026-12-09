import { Monitor, Moon, RotateCcw, SlidersHorizontal, Sun } from "lucide-react";

import {
  Panel,
  PanelHeader,
  SegmentedControl,
  TerminalButton,
  TerminalSwitch,
  type MotionMode,
  type TableDensityMode,
  type UiScalePercent,
} from "@/design-system";
import type { ThemeMode } from "@/lib/preferences/theme";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

const THEME_ITEMS: ReadonlyArray<{ id: ThemeMode; label: string; icon: React.ReactNode }> = [
  { id: "light", label: "Светлая", icon: <Sun /> },
  { id: "dark", label: "Тёмная", icon: <Moon /> },
  { id: "system", label: "Системная", icon: <Monitor /> },
];

const DENSITY_ITEMS: ReadonlyArray<{ id: TableDensityMode; label: string }> = [
  { id: "standard", label: "Стандарт (30 px)" },
  { id: "compact", label: "Компакт (24 px)" },
];

const SCALE_ITEMS: ReadonlyArray<{ id: UiScalePercent; label: string }> = [
  { id: "90", label: "90%" },
  { id: "100", label: "100%" },
  { id: "110", label: "110%" },
  { id: "125", label: "125%" },
  { id: "150", label: "150%" },
];

const MOTION_ITEMS: ReadonlyArray<{ id: MotionMode; label: string }> = [
  { id: "standard", label: "Standard" },
  { id: "fast", label: "Fast (0.5×)" },
  { id: "reduced", label: "Reduced" },
  { id: "off", label: "Off (0 ms)" },
];

/**
 * Institutional Appearance Settings Card (MD §23, §31.3):
 * - Immediate application & cross-window synchronization without modifying session/lock.
 * - Controls Theme (Light/Dark/System), Table Density (30px/24px), UI Scale (90–150%),
 *   Motion Mode (Standard/Fast/Reduced/Off), Quote Flash (On/Off), and Reset.
 */
export function AppearanceSettingsCard() {
  const themeMode = usePreferencesStore((s) => s.values.theme_mode);
  const tableDensity = usePreferencesStore((s) => s.values.table_density);
  const uiScale = usePreferencesStore((s) => s.values.ui_scale);
  const motionMode = usePreferencesStore((s) => s.values.motion_mode);
  const quoteFlash = usePreferencesStore((s) => s.values.quote_flash);
  const setPreference = usePreferencesStore((s) => s.setPreference);
  const resetPreferences = usePreferencesStore((s) => s.resetPreferences);

  return (
    <Panel
      header={
        <PanelHeader
          icon={<SlidersHorizontal />}
          title="Внешний вид и плотность терминала"
          meta="Синхронизируется между окнами"
          actions={
            <TerminalButton
              size="xs"
              variant="ghost"
              leftIcon={<RotateCcw />}
              onClick={resetPreferences}
              title="Сбросить настройки внешнего вида по умолчанию"
            >
              Сброс
            </TerminalButton>
          }
        />
      }
      padded
    >
      <div className="divide-y divide-[var(--border-subtle)] text-[13px]">
        <div className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0">
          <div>
            <div className="font-medium text-[var(--text-primary)]">Тема оформления</div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Единая геометрия Light (#E9EEF5) / Dark (#10151D) без перезагрузки
            </div>
          </div>
          <SegmentedControl
            aria-label="Выбор темы оформления"
            items={THEME_ITEMS}
            value={themeMode}
            onChange={(val) => setPreference("theme_mode", val)}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div>
            <div className="font-medium text-[var(--text-primary)]">Плотность таблиц</div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              По умолчанию Standard (30 px). Специализированные DOM и Tick Tape сохраняют свою геометрию.
            </div>
          </div>
          <SegmentedControl
            aria-label="Плотность таблиц"
            items={DENSITY_ITEMS}
            value={tableDensity}
            onChange={(val) => setPreference("table_density", val)}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div>
            <div className="font-medium text-[var(--text-primary)]">Масштаб интерфейса</div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Отдельная настройка масштабирования без автодобавления панелей на ultrawide
            </div>
          </div>
          <SegmentedControl
            aria-label="Масштаб интерфейса"
            items={SCALE_ITEMS}
            value={uiScale}
            onChange={(val) => setPreference("ui_scale", val)}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div>
            <div className="font-medium text-[var(--text-primary)]">Анимации (Motion System)</div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Системный prefers-reduced-motion имеет приоритет; Lock и котировки всегда 0 ms.
            </div>
          </div>
          <SegmentedControl
            aria-label="Режим анимаций"
            items={MOTION_ITEMS}
            value={motionMode}
            onChange={(val) => setPreference("motion_mode", val)}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-2.5 last:pb-0">
          <div>
            <div className="font-medium text-[var(--text-primary)]">Подсветка тиков (Quote Flash)</div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Кратковременная подсветка изменившейся ячейки цены (подавляется в Reduced / Off)
            </div>
          </div>
          <TerminalSwitch
            aria-label="Подсветка тиков"
            checked={quoteFlash === "on"}
            onChange={(checked) => setPreference("quote_flash", checked ? "on" : "off")}
            label={quoteFlash === "on" ? "Вкл" : "Выкл"}
          />
        </div>
      </div>
    </Panel>
  );
}
