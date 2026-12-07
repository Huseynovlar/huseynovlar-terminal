import {
  Activity,
  Banknote,
  Bell,
  BookOpen,
  Bot,
  Building2,
  Calculator,
  Calendar,
  Coins,
  FileSearch,
  FileText,
  Gauge,
  Gem,
  Globe,
  Grid2x2,
  Home,
  Landmark,
  Layers,
  LayoutGrid,
  type LucideIcon,
  Newspaper,
  PieChart,
  Scale,
  Server,
  Settings,
  Terminal,
  TrendingUp,
  Wallet,
} from "lucide-react";

import { getDictionary, type TranslationDict } from "@/framework/i18n";
import type { LanguageMode } from "@/framework/terminal-store";

export type NavBadge = "new" | "updated" | "soon";
export type AppPath = string;

export interface NavSubItem {
  id: string;
  title: string;
  url: AppPath;
  icon?: LucideIcon;
  badge?: NavBadge;
  disabled?: boolean;
  newTab?: boolean;
}

interface NavItemBase {
  id: string;
  title: string;
  icon?: LucideIcon;
  badge?: NavBadge;
  disabled?: boolean;
  newTab?: boolean;
}

export interface NavMainLinkItem extends NavItemBase {
  url: AppPath;
  subItems?: never;
}

export interface NavMainParentItem extends NavItemBase {
  subItems: NavSubItem[];
}

export type NavMainItem = NavMainLinkItem | NavMainParentItem;

export interface NavGroup {
  id: number;
  label?: string;
  items: NavMainItem[];
}

export function applySidebarOrder<T extends { id: string }>(items: T[], order: readonly string[]): T[] {
  if (order.length === 0) return items;
  const rank = new Map(order.map((id, idx) => [id, idx]));
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const ra = rank.get(a.item.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.item.id) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb || a.idx - b.idx;
    })
    .map((x) => x.item);
}

/**
 * Clean root-route 4-block navigation architecture (fix-chunk-1 §3.2 & terminal_architecture_map.md §2).
 * Supports reordering both groups and individual items across/within groups.
 */
export function buildSidebarItems(
  dict: TranslationDict,
  hiddenPageIds: string[] = [],
  sidebarOrder: readonly string[] = [],
): NavGroup[] {
  const hidden = new Set(hiddenPageIds);
  const groups: NavGroup[] = [
    {
      id: 1,
      label: "Терминал",
      items: [
        { id: "home", title: dict.nav.home, url: "/dashboard", icon: Home },
        { id: "hubs", title: dict.nav.hubs, url: "/portfolio", icon: Layers },
        { id: "accounts", title: "Счета и Брокеры", url: "/accounts", icon: Wallet },
        { id: "robots", title: dict.nav.robots, url: "/robots", icon: Bot },
        { id: "journal", title: dict.nav.journal, url: "/journal", icon: BookOpen },
        { id: "treasury", title: dict.nav.treasury, url: "/treasury", icon: Banknote },
        { id: "analytics", title: dict.nav.analytics, url: "/analytics", icon: Gauge },
        { id: "dividends", title: "Дивиденды и Доход", url: "/dividends", icon: Coins },
        { id: "briefs", title: "Отчёты дня (EOD)", url: "/briefs", icon: FileText },
        { id: "alerts", title: "Центр алертов", url: "/alerts", icon: Bell },
        { id: "calculators", title: "Центр калькуляторов", url: "/calculators", icon: Calculator },
        { id: "console", title: "Командная консоль", url: "/console", icon: Terminal },
      ],
    },
    {
      id: 2,
      label: "Рынки и Аналитика",
      items: [
        { id: "research-markets", title: "Market Explorer", url: "/research/markets", icon: Globe },
        { id: "research-lists", title: "Списки и Корзины", url: "/research/lists", icon: Layers },
        { id: "tickers", title: "Справочник рынков", url: "/markets", icon: BookOpen },
        { id: "multichart", title: "Мультиграфик", url: "/multichart", icon: LayoutGrid },
        { id: "treemap", title: dict.nav.treemap, url: "/heatmap", icon: Grid2x2 },
        { id: "stat-arb", title: "Стат. арбитраж и Спреды", url: "/stat-arb", icon: Scale },
        { id: "diversification", title: "Диверсификация и ETF", url: "/diversification", icon: PieChart },
        { id: "options", title: "Опционы и Волатильность", url: "/options", icon: TrendingUp },
        { id: "seasonality", title: "Сезонность и Pro Quant", url: "/seasonality", icon: TrendingUp },
        { id: "derivatives", title: "Деривативы и Ончейн", url: "/onchain", icon: Activity },
        { id: "valuation", title: "Оценка акций и SEC", url: "/valuation", icon: FileSearch },
        { id: "commodities", title: "Сырьё и Физические рынки", url: "/commodities", icon: Gem },
      ],
    },
    {
      id: 3,
      label: "Институционал, Макро и Новости",
      items: [
        { id: "macro", title: "Макро, Облигации и COT", url: "/macro", icon: Landmark },
        { id: "ownership", title: "Владение и Фонды", url: "/ownership", icon: Building2 },
        { id: "global-map", title: "Глобальная карта (BMAP)", url: "/bmap", icon: Globe },
        { id: "calendar", title: "Календари", url: "/calendars", icon: Calendar },
        { id: "news", title: dict.nav.news, url: "/news", icon: Newspaper },
      ],
    },
    {
      id: 4,
      label: "Система",
      items: [
        { id: "infrastructure", title: "Инфраструктура MT5", url: "/infrastructure", icon: Server },
        { id: "settings", title: "Настройки", url: "/settings", icon: Settings },
      ],
    },
  ];

  // Check if sidebarOrder contains group:item mappings (`g:1:home`, etc.) for cross-group moves
  const groupAssignments = new Map<string, number>();
  for (const token of sidebarOrder) {
    const match = /^g:(\d+):(.+)$/.exec(token);
    if (match) {
      groupAssignments.set(match[2], Number(match[1]));
    }
  }

  let effectiveGroups = groups;
  if (groupAssignments.size > 0) {
    const allItems = groups.flatMap((g) => g.items);
    const byGroup = new Map<number, NavMainItem[]>(groups.map((g) => [g.id, []]));
    for (const item of allItems) {
      const assigned = groupAssignments.get(item.id);
      const origGroup = groups.find((g) => g.items.some((i) => i.id === item.id))?.id ?? 1;
      const targetGroupId = assigned && byGroup.has(assigned) ? assigned : origGroup;
      byGroup.get(targetGroupId)?.push(item);
    }
    effectiveGroups = groups.map((g) => ({
      ...g,
      items: byGroup.get(g.id) ?? [],
    }));
  }

  const orderedGroups =
    sidebarOrder.length > 0
      ? applySidebarOrder(
          effectiveGroups.map((g) => ({ ...g, _sortId: String(g.id), id: String(g.id) })),
          sidebarOrder,
        ).map((g) => ({ id: Number(g._sortId), label: g.label, items: g.items }))
      : effectiveGroups;

  return orderedGroups
    .map((group) => ({
      ...group,
      items: applySidebarOrder(
        group.items.filter((item) => !hidden.has(item.id)),
        sidebarOrder,
      ),
    }))
    .filter((group) => group.items.length > 0);
}

export function getSidebarItemsForLang(lang: LanguageMode, hiddenPageIds: string[] = []): NavGroup[] {
  return buildSidebarItems(getDictionary(lang), hiddenPageIds);
}

export const sidebarItems: NavGroup[] = buildSidebarItems(getDictionary("ru"));
