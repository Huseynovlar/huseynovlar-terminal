import { Maximize2, Minimize2, PanelBottom, PanelLeft, PanelRight } from "lucide-react";

import { IconButton, type WorkspacePanelConfig } from "@/design-system";

interface BarAccount {
  id: string;
  name?: string | null;
  mt5_login?: string | number | null;
}
interface BarRobot {
  account_id: string;
  magic_number?: number | string | null;
}

export interface AssetWorkspaceBarProps {
  accounts: readonly BarAccount[];
  robots: readonly BarRobot[];
  selectedAccountId: string;
  onSelectAll: () => void;
  onSelectAccount: (accountId: string) => void;
  onOpenHud: () => void;
  panels: readonly WorkspacePanelConfig[];
  onTogglePanel: (panelId: string) => void;
  focusedPanelId: string | null;
  onFocus: () => void;
  onExitFocus: () => void;
}

const PANEL_ICONS: Record<string, React.ReactNode> = {
  intelligence: <PanelLeft />,
  microstructure: <PanelRight />,
  dock: <PanelBottom />,
};

const TEXT_BTN =
  "inline-flex h-[var(--control-sm)] max-w-[160px] shrink-0 items-center truncate rounded-[4px] border-0 px-2.5 font-sans text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)]";
const ICON_ACTIVE = "border-0 bg-[var(--bg-selected)] text-[var(--color-primary)] hover:bg-[var(--bg-selected)]";
const ICON_IDLE =
  "border-0 bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";

/** Unified 40px Asset Terminal row: account switcher + HUD (left), panel toggles + Focus (right). */
export function AssetWorkspaceBar({
  accounts,
  robots,
  selectedAccountId,
  onSelectAll,
  onSelectAccount,
  onOpenHud,
  panels,
  onTogglePanel,
  focusedPanelId,
  onFocus,
  onExitFocus,
}: AssetWorkspaceBarProps) {
  const focused = focusedPanelId !== null;
  return (
    <div
      data-ds-asset-workspace-bar="true"
      className="flex h-[var(--page-toolbar-height)] shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2"
    >
      <div className="flex min-w-0 items-center gap-1">
        {accounts.length > 0 ? (
          <>
            <button
              type="button"
              aria-pressed={selectedAccountId === "ALL"}
              onClick={onSelectAll}
              title={`Показать все подключённые счета (${accounts.length})`}
              className={`${TEXT_BTN} ${
                selectedAccountId === "ALL"
                  ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                  : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              Все счета
            </button>
            {accounts.map((acc) => {
              const robot = robots.find((r) => r.account_id === acc.id);
              const label = acc.name?.trim() ? acc.name.trim() : `#${acc.mt5_login}`;
              const tip = `${label}${acc.mt5_login && label !== `#${acc.mt5_login}` ? ` (#${acc.mt5_login})` : ""}${robot ? ` · EA #${robot.magic_number}` : ""}`;
              const active = selectedAccountId === acc.id;
              return (
                <button
                  key={acc.id}
                  type="button"
                  title={tip}
                  aria-pressed={active}
                  onClick={() => onSelectAccount(acc.id)}
                  className={`${TEXT_BTN} ${
                    active
                      ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                      : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={onOpenHud}
              title="Открыть полный инспектор телеметрии ep_ipc"
              className={`${TEXT_BTN} bg-transparent font-medium text-[var(--color-primary)] hover:bg-[var(--bg-selected)]`}
            >
              HUD
            </button>
          </>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {panels.map((panel) =>
          PANEL_ICONS[panel.id] ? (
            <IconButton
              key={panel.id}
              size="sm"
              variant="ghost"
              icon={PANEL_ICONS[panel.id]}
              onClick={() => onTogglePanel(panel.id)}
              aria-pressed={panel.visible}
              label={panel.visible ? `Скрыть: ${panel.label}` : `Показать: ${panel.label}`}
              className={panel.visible ? ICON_ACTIVE : ICON_IDLE}
            />
          ) : null,
        )}
        <IconButton
          size="sm"
          variant="ghost"
          icon={focused ? <Minimize2 /> : <Maximize2 />}
          onClick={focused ? onExitFocus : onFocus}
          aria-pressed={focused}
          label={focused ? "Восстановить раскладку (Esc)" : "Фокус на основном графике"}
          className={focused ? ICON_ACTIVE : ICON_IDLE}
        />
      </div>
    </div>
  );
}
