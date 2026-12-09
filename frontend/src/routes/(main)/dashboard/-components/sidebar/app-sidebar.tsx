import { type FormEvent, useMemo, useState } from "react";

import { Link } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  ExternalLink,
  Link2,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { AppLogo } from "@/components/app-logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import { useI18n } from "@/framework/i18n";
import { useTerminalStore } from "@/framework/terminal-store";
import { buildSidebarItems, type NavGroup } from "@/navigation/sidebar/sidebar-items";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

import { NavMain } from "./nav-main";

export interface CurrentTerminalUser {
  readonly id: string;
  readonly username?: string;
  readonly name: string;
  readonly email: string;
  readonly avatar: string;
  readonly role: string;
}

function encodeSidebarOrder(groups: NavGroup[]): string[] {
  const tokens: string[] = [];
  for (const g of groups) {
    tokens.push(String(g.id));
  }
  for (const g of groups) {
    for (const item of g.items) {
      tokens.push(item.id);
      tokens.push(`g:${g.id}:${item.id}`);
    }
  }
  return tokens;
}

/**
 * Institutional Sidebar with inline "Edit Menu" reordering (groups + individual links within & across groups)
 * and Custom Links, persisted on the server via user.preferences.
 * Theme & Sound buttons removed per fix-chunk-1 §3.2 (they live strictly in User DropMenu).
 */
export function AppSidebar({
  currentUser: _currentUser,
  ...props
}: React.ComponentProps<typeof Sidebar> & { readonly currentUser: CurrentTerminalUser }) {
  const { t } = useI18n();
  const hiddenPageIds = useTerminalStore((s) => s.hiddenPageIds);
  const sidebarOrder = useTerminalStore((s) => s.sidebarOrder);
  const setSidebarOrder = useTerminalStore((s) => s.setSidebarOrder);
  const customMenuLinks = useTerminalStore((s) => s.customMenuLinks);
  const addCustomMenuLink = useTerminalStore((s) => s.addCustomMenuLink);
  const removeCustomMenuLink = useTerminalStore((s) => s.removeCustomMenuLink);

  const [editMode, setEditMode] = useState(false);
  const [linkTitle, setLinkTitle] = useState("");
  const [linkUrl, setLinkUrl] = useState("");

  const { sidebarCollapsible, isSynced } = usePreferencesStore(
    useShallow((s) => ({
      sidebarCollapsible: s.values.sidebar_collapsible,
      isSynced: s.isSynced,
    })),
  );

  // Part 0: Always use flat flush variant="sidebar" (margin: 0, border-radius: 0, 1px right border)
  const variant = "sidebar" as const;
  const collapsible = isSynced ? sidebarCollapsible : (props.collapsible ?? "icon");
  const items = useMemo(() => buildSidebarItems(t, hiddenPageIds, sidebarOrder), [t, hiddenPageIds, sidebarOrder]);

  function moveGroup(index: number, delta: -1 | 1) {
    const next = [...items];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setSidebarOrder(encodeSidebarOrder(next));
  }

  function moveItem(groupIdx: number, itemIdx: number, delta: -1 | 1) {
    const next = items.map((g) => ({ ...g, items: [...g.items] }));
    const group = next[groupIdx];
    if (!group) return;
    const targetIdx = itemIdx + delta;

    if (targetIdx >= 0 && targetIdx < group.items.length) {
      [group.items[itemIdx], group.items[targetIdx]] = [group.items[targetIdx], group.items[itemIdx]];
    } else if (delta === -1 && groupIdx > 0) {
      // Move item up into previous group
      const [moved] = group.items.splice(itemIdx, 1);
      if (moved) next[groupIdx - 1].items.push(moved);
    } else if (delta === 1 && groupIdx < next.length - 1) {
      // Move item down into next group
      const [moved] = group.items.splice(itemIdx, 1);
      if (moved) next[groupIdx + 1].items.unshift(moved);
    } else {
      return;
    }

    setSidebarOrder(encodeSidebarOrder(next));
  }

  function handleAddLink(e: FormEvent) {
    e.preventDefault();
    const title = linkTitle.trim();
    const url = linkUrl.trim();
    if (!title || !url) return;
    const isExternal = /^https?:\/\//i.test(url);
    addCustomMenuLink({ title, url, newTab: isExternal });
    setLinkTitle("");
    setLinkUrl("");
    notify.success(t.common.savedSuccess, title);
  }

  return (
    <Sidebar {...props} variant={variant} collapsible={collapsible}>
      <SidebarHeader className="flex h-[var(--topbar-height)] shrink-0 justify-center border-b border-[var(--border-subtle)] px-2 py-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              className="h-[var(--sidebar-row)] gap-2 px-1.5 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
              render={<Link to="/dashboard" />}
            >
              <AppLogo className="size-6 shrink-0" />
              <span className="truncate text-[13px] leading-none font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
                {APP_CONFIG.name}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent className="scroll-owner min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-2">
        {editMode ? (
          <div className="space-y-2 px-2 py-1.5">
            <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Порядок блоков и пунктов
            </div>
            {items.map((group, gIdx) => (
              <div
                key={group.id}
                className="space-y-1 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5"
              >
                <div className="flex items-center justify-between px-1 text-[11px] font-semibold text-[var(--text-primary)]">
                  <span className="truncate">{group.label || group.id}</span>
                  <div className="flex items-center gap-0.5">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={gIdx === 0}
                      onClick={() => moveGroup(gIdx, -1)}
                      aria-label="Переместить блок вверх"
                    >
                      <ArrowUp className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={gIdx === items.length - 1}
                      onClick={() => moveGroup(gIdx, 1)}
                      aria-label="Переместить блок вниз"
                    >
                      <ArrowDown className="size-3" />
                    </Button>
                  </div>
                </div>

                <div className="space-y-0.5">
                  {group.items.map((item, iIdx) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-1 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
                    >
                      <span className="truncate text-[var(--text-secondary)]">{item.title}</span>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          disabled={gIdx === 0 && iIdx === 0}
                          onClick={() => moveItem(gIdx, iIdx, -1)}
                          aria-label="Переместить пункт вверх"
                        >
                          <ArrowUp className="size-2.5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          disabled={gIdx === items.length - 1 && iIdx === group.items.length - 1}
                          onClick={() => moveItem(gIdx, iIdx, 1)}
                          aria-label="Переместить пункт вниз"
                        >
                          <ArrowDown className="size-2.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            <div className="border-t border-[var(--border-subtle)] pt-2">
              <div className="mb-1.5 px-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Пользовательские ссылки
              </div>
              <form onSubmit={handleAddLink} className="space-y-1.5">
                <Input
                  className="h-[var(--control-sm)] text-[12px]"
                  placeholder="Название (напр. TradingView)"
                  value={linkTitle}
                  onChange={(e) => setLinkTitle(e.target.value)}
                />
                <Input
                  className="h-[var(--control-sm)] font-mono text-[12px]"
                  placeholder="https://… или /markets"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                />
                <Button type="submit" size="sm" variant="secondary" className="h-[var(--control-sm)] w-full gap-1">
                  <Plus className="size-3.5" />
                  Добавить ссылку
                </Button>
              </form>
              {customMenuLinks.length > 0 ? (
                <div className="mt-2 space-y-1">
                  {customMenuLinks.map((lnk) => (
                    <div
                      key={lnk.id}
                      className="flex items-center justify-between gap-1 rounded-[var(--radius-control)] border border-[var(--border-subtle)] px-2 py-1 text-[12px]"
                    >
                      <span className="truncate">{lnk.title}</span>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        className="text-destructive"
                        onClick={() => removeCustomMenuLink(lnk.id)}
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            <NavMain items={items} />
            {customMenuLinks.length > 0 ? (
              <SidebarGroup>
                <SidebarGroupLabel className="group-data-[collapsible=icon]:pointer-events-none">
                  Ссылки
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {customMenuLinks.map((lnk) => {
                      const isExternal = lnk.newTab || /^https?:\/\//i.test(lnk.url);
                      return (
                        <SidebarMenuItem key={lnk.id}>
                          <SidebarMenuButton
                            tooltip={lnk.title}
                            render={
                              isExternal ? (
                                <a href={lnk.url} target="_blank" rel="noreferrer noopener" />
                              ) : (
                                <Link to={lnk.url as never} />
                              )
                            }
                          >
                            {isExternal ? <ExternalLink className="size-4" /> : <Link2 className="size-4" />}
                            <span>{lnk.title}</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            ) : null}
          </>
        )}
      </SidebarContent>

      <SidebarFooter className="shrink-0 border-t border-[var(--border-subtle)] p-1.5">
        <SidebarMenu className="gap-0.5">
          {typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window) ? (
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="Скачать Desktop-приложение"
                render={<Link to={"/settings?section=desktop" as never} />}
                className="h-[var(--sidebar-row)] text-[var(--color-primary)]"
              >
                <Download className="size-4" />
                <span>Скачать Desktop</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
        </SidebarMenu>
        <div className="group-data-[collapsible=icon]:hidden">
          <Button
            type="button"
            size="sm"
            variant={editMode ? "default" : "ghost"}
            className="h-[var(--sidebar-row)] w-full justify-start gap-2 px-2 text-[12px] font-medium"
            onClick={() => setEditMode((v) => !v)}
          >
            {editMode ? <Check className="size-3.5 shrink-0" /> : <Pencil className="size-3.5 shrink-0" />}
            <span>{editMode ? t.common.save : "Редактировать меню"}</span>
          </Button>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
