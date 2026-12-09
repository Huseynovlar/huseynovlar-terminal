import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftRight,
  Bookmark,
  Calculator,
  Check,
  Copy,
  ExternalLink,
  Landmark,
  Layers,
  Pencil,
  Percent,
  Save,
  ShieldAlert,
  Trash2,
  TrendingUp,
} from "lucide-react";

import { DropSelect, PageHeader, useContextMenu } from "@/components/core";
import { buildCalculatorContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/_terminal/calculators")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "mt5") as
      | "mt5"
      | "dividend"
      | "compound"
      | "neutral"
      | "kelly"
      | "crypto"
      | "fx"
      | "bonds",
  }),
  component: CalculatorsPage,
});

interface AccountOpt {
  id: string;
  label: string;
  balance: number;
  currency: string;
}

interface ServerCalculatorPreset {
  id: string;
  calculator_id: string;
  name: string;
  params_json: Record<string, unknown>;
  updated_at?: string | null;
}

const TABS = [
  { id: "mt5" as const, label: "1. Позиция MT5 (USC/USD)", icon: Calculator },
  { id: "dividend" as const, label: "2. Дивиденды / DRIP", icon: TrendingUp },
  { id: "compound" as const, label: "3. Сложный % / DCA / CPI", icon: Percent },
  { id: "neutral" as const, label: "4. Dollar-Neutral", icon: Layers },
  { id: "kelly" as const, label: "5. Kelly / Risk of Ruin", icon: ShieldAlert },
  { id: "crypto" as const, label: "6. Маржа / Ликвидация", icon: ShieldAlert },
  { id: "fx" as const, label: "7. Конвертер ЦБ + Крипто", icon: ArrowLeftRight },
  { id: "bonds" as const, label: "8. Облигации YTM и Лестница", icon: Landmark },
];

function CalculatorsPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const { openMenu, contextMenuNode } = useContextMenu();
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Live data from backend
  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [fxRates, setFxRates] = useState<Record<string, number>>({
    USD: 1,
    EUR: 0.92,
    GBP: 0.79,
    JPY: 154.2,
    CHF: 0.88,
    AZN: 1.7,
    BTC: 1 / 96_500,
    ETH: 1 / 3_420,
    XAU: 1 / 2_650,
  });
  const [cpiPct, setCpiPct] = useState(2.7);
  const [treasuryYields, setTreasuryYields] = useState<Record<string, number>>({
    "3M": 4.52,
    "6M": 4.46,
    "1Y": 4.32,
    "2Y": 4.24,
    "5Y": 4.18,
    "10Y": 4.34,
  });

  useEffect(() => {
    apiRequest<{ items?: Array<{ id: string; account_name?: string; login?: string; balance?: number; currency?: string }> }>("/accounts")
      .then((res) => {
        const list = (res.items ?? []).map((a) => ({
          id: a.id,
          label: `${a.account_name || a.login || a.id} (${a.currency || "USD"})`,
          balance: Number(a.balance || 0),
          currency: (a.currency || "USD").toUpperCase(),
        }));
        setAccounts(list);
      })
      .catch(() => {});

    apiRequest<{ rates?: Record<string, number> }>("/institutional/fx/frankfurter?base=USD")
      .then((res) => {
        if (res.rates) {
          setFxRates((prev) => ({ ...prev, ...res.rates, USD: 1, AZN: 1.7 }));
        }
      })
      .catch(() => {});

    apiRequest<{ us_treasury_curve?: Array<{ tenor?: string; yield_pct?: number }>; cpi_yoy_pct?: number }>("/institutional/macro")
      .then((res) => {
        if (typeof res.cpi_yoy_pct === "number") setCpiPct(res.cpi_yoy_pct);
        if (Array.isArray(res.us_treasury_curve)) {
          const map: Record<string, number> = {};
          for (const pt of res.us_treasury_curve) {
            if (pt.tenor && typeof pt.yield_pct === "number") map[pt.tenor] = pt.yield_pct;
          }
          if (Object.keys(map).length > 0) setTreasuryYields((prev) => ({ ...prev, ...map }));
        }
      })
      .catch(() => {});
  }, []);

  const copyResult = useCallback((id: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    soundEngine.play("levelClick");
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1200);
  }, []);

  const [presets, setPresets] = useState<ServerCalculatorPreset[]>([]);
  const [presetNameInput, setPresetNameInput] = useState("");
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editingPresetName, setEditingPresetName] = useState("");
  const [presetBusy, setPresetBusy] = useState(false);

  const loadPresets = useCallback(async (calcId: string) => {
    try {
      const rows = await apiRequest<ServerCalculatorPreset[]>(
        `/calculators/presets?calculator_id=${encodeURIComponent(calcId)}`,
      );
      setPresets(Array.isArray(rows) ? rows : []);
    } catch {
      setPresets([]);
    }
  }, []);

  useEffect(() => {
    void loadPresets(search.tab);
  }, [search.tab, loadPresets]);

  // --- 1. MT5 Position Size & Risk ---
  const [mt5AccountId, setMt5AccountId] = useState("manual");
  const [mt5Currency, setMt5Currency] = useState<"USD" | "USC">("USD");
  const [mt5Balance, setMt5Balance] = useState(10_000);
  const [mt5Symbol, setMt5Symbol] = useState("XAUUSD");
  const [mt5Entry, setMt5Entry] = useState(2650.0);
  const [mt5Sl, setMt5Sl] = useState(2635.0);
  const [mt5Tp, setMt5Tp] = useState(2695.0);
  const [mt5RiskPct, setMt5RiskPct] = useState(1.0);
  const [mt5Leverage, setMt5Leverage] = useState(100);

  const mt5Calc = useMemo(() => {
    const balUsd = mt5Currency === "USC" ? mt5Balance / 100 : mt5Balance;
    const targetRiskUsd = balUsd * (mt5RiskPct / 100);
    const slDist = Math.abs(mt5Entry - mt5Sl);
    const tpDist = Math.abs(mt5Tp - mt5Entry);
    const contractSize = mt5Symbol.includes("XAU") ? 100 : mt5Symbol.includes("BTC") ? 1 : 100_000;
    const pipValuePerLot = mt5Symbol.includes("XAU") ? 100 : mt5Symbol.includes("JPY") ? 650 : 100_000;
    const lotStep = 0.01;
    const rawLots = slDist > 0 ? Math.max(0, targetRiskUsd / (slDist * contractSize)) : 0;
    const lots = rawLots > 0 ? Math.max(lotStep, Math.floor(rawLots / lotStep) * lotStep) : 0;
    const actualRiskUsd = lots * slDist * contractSize;
    const actualRiskPct = balUsd > 0 ? (actualRiskUsd / balUsd) * 100 : 0;
    const marginUsd = (lots * contractSize * mt5Entry) / Math.max(1, mt5Leverage);
    const rr = slDist > 0 ? tpDist / slDist : 0;
    const rewardUsd = actualRiskUsd * rr;
    return {
      balUsd,
      targetRiskUsd,
      riskUsd: actualRiskUsd,
      actualRiskPct,
      rawLots,
      lots,
      lotStep,
      pointValUsd: lots * (pipValuePerLot / 100),
      marginUsd,
      rr,
      rewardUsd,
    };
  }, [mt5Balance, mt5Currency, mt5Entry, mt5Sl, mt5Tp, mt5RiskPct, mt5Leverage, mt5Symbol]);

  // --- 2. Quick Dividend & DRIP ---
  const [divCap, setDivCap] = useState(25_000);
  const [divYield, setDivYield] = useState(4.2);
  const [divTax, setDivTax] = useState(15);
  const [divYears, setDivYears] = useState(10);
  const [divGrowth, setDivGrowth] = useState(7.0);
  const divCalc = useMemo(() => {
    const netMult = 1 - divTax / 100;
    const annualNet = divCap * (divYield / 100) * netMult;
    let capDrip = divCap;
    for (let i = 0; i < divYears; i++) {
      capDrip = capDrip * (1 + divGrowth / 100) + capDrip * (divYield / 100) * netMult;
    }
    return { annualNet, monthlyNet: annualNet / 12, capDrip, futureAnnualNet: capDrip * (divYield / 100) * netMult };
  }, [divCap, divYield, divTax, divYears, divGrowth]);

  // --- 3. Compound Interest / DCA / CPI ---
  const [compStart, setCompStart] = useState(20_000);
  const [compMonthly, setCompMonthly] = useState(500);
  const [compRate, setCompRate] = useState(10.0);
  const [compYears, setCompYears] = useState(15);
  const compCalc = useMemo(() => {
    const rows: Array<{ year: number; nominal: number; real: number; contributed: number }> = [];
    let nom = compStart;
    let contrib = compStart;
    const r = compRate / 100;
    const inf = cpiPct / 100;
    for (let y = 1; y <= compYears; y++) {
      nom = (nom + compMonthly * 12) * (1 + r);
      contrib += compMonthly * 12;
      const real = nom / (1 + inf) ** y;
      rows.push({ year: y, nominal: Math.round(nom), real: Math.round(real), contributed: Math.round(contrib) });
    }
    const last = rows[rows.length - 1] ?? { nominal: compStart, real: compStart, contributed: compStart };
    return { rows, last };
  }, [compStart, compMonthly, compRate, compYears, cpiPct]);

  // --- 4. Dollar-Neutral (Stat-Arb) ---
  const [dnCapital, setDnCapital] = useState(50_000);
  const [dnPriceA, setDnPriceA] = useState(230);
  const [dnPriceB, setDnPriceB] = useState(425);
  const [dnBeta, setDnBeta] = useState(1.18);
  const [dnVolA, setDnVolA] = useState(24);
  const [dnVolB, setDnVolB] = useState(20);
  const dnCalc = useMemo(() => {
    const legAUsd = dnCapital / (1 + dnBeta);
    const legBUsd = dnCapital - legAUsd;
    const volWeightA = (1 / Math.max(1, dnVolA)) / (1 / Math.max(1, dnVolA) + 1 / Math.max(1, dnVolB));
    return {
      legAUsd,
      legBUsd,
      qtyA: dnPriceA > 0 ? legAUsd / dnPriceA : 0,
      qtyB: dnPriceB > 0 ? legBUsd / dnPriceB : 0,
      volAdjAUsd: dnCapital * volWeightA,
      volAdjBUsd: dnCapital * (1 - volWeightA),
    };
  }, [dnCapital, dnPriceA, dnPriceB, dnBeta, dnVolA, dnVolB]);

  // --- 5. Kelly / Half-Kelly & Risk of Ruin ---
  const [kellyWinRate, setKellyWinRate] = useState(54);
  const [kellyPayoff, setKellyPayoff] = useState(1.6);
  const [kellyDdLimit, setKellyDdLimit] = useState(20);
  const kellyCalc = useMemo(() => {
    const p = kellyWinRate / 100;
    const q = 1 - p;
    const b = Math.max(0.01, kellyPayoff);
    const fullKelly = Math.max(0, (p * b - q) / b) * 100;
    const halfKelly = fullKelly / 2;
    const edge = p * b - q;
    const riskUnits = halfKelly > 0 ? kellyDdLimit / Math.max(0.25, halfKelly) : 100;
    const rorPct = edge <= 0 ? 100 : Math.min(100, Math.pow(Math.max(0.01, (1 - edge) / (1 + edge)), riskUnits) * 100);
    return { fullKelly, halfKelly, quarterKelly: fullKelly / 4, edge, rorPct };
  }, [kellyWinRate, kellyPayoff, kellyDdLimit]);

  // --- 6. Crypto Futures Margin & Liquidation ---
  const [crSide, setCrSide] = useState<"LONG" | "SHORT">("LONG");
  const [crMode, setCrMode] = useState<"ISOLATED" | "CROSS">("ISOLATED");
  const [crEntry, setCrEntry] = useState(96_000);
  const [crExit, setCrExit] = useState(102_000);
  const [crMargin, setCrMargin] = useState(2_000);
  const [crLev, setCrLev] = useState(10);
  const [crFeePct, setCrFeePct] = useState(0.05);
  const crCalc = useMemo(() => {
    const notional = crMargin * crLev;
    const qty = crEntry > 0 ? notional / crEntry : 0;
    const mmr = crMode === "ISOLATED" ? 0.005 : 0.004;
    const liqPrice =
      crSide === "LONG"
        ? crEntry * (1 - 1 / Math.max(1, crLev) + mmr)
        : crEntry * (1 + 1 / Math.max(1, crLev) - mmr);
    const grossPnl = crSide === "LONG" ? (crExit - crEntry) * qty : (crEntry - crExit) * qty;
    const fees = notional * (crFeePct / 100) * 2;
    const netPnl = grossPnl - fees;
    const roePct = crMargin > 0 ? (netPnl / crMargin) * 100 : 0;
    return { notional, qty, liqPrice: Math.max(0, liqPrice), fees, netPnl, roePct };
  }, [crSide, crMode, crEntry, crExit, crMargin, crLev, crFeePct]);

  // --- 7. FX & Crypto Converter (Frankfurter) ---
  const [fxAmount, setFxAmount] = useState(10_000);
  const [fxFrom, setFxFrom] = useState("USD");
  const fxConverted = useMemo(() => {
    const fromRate = fxRates[fxFrom] || 1;
    const usdAmount = fxAmount / fromRate;
    return Object.entries(fxRates).map(([code, rate]) => ({
      code,
      amount: usdAmount * rate,
    }));
  }, [fxAmount, fxFrom, fxRates]);

  // --- 8. Bonds YTM, Modified Duration & US Treasury Ladder ---
  const [bondFace, setBondFace] = useState(1000);
  const [bondPrice, setBondPrice] = useState(965);
  const [bondCouponPct, setBondCouponPct] = useState(4.25);
  const [bondYears, setBondYears] = useState(5);
  const [ladderCap, setLadderCap] = useState(120_000);
  const bondCalc = useMemo(() => {
    const coupon = bondFace * (bondCouponPct / 100);
    const ytm = (((coupon + (bondFace - bondPrice) / Math.max(1, bondYears)) / ((bondFace + bondPrice) / 2)) * 100);
    const y = ytm / 100;
    let pvWeighted = 0;
    let pvTotal = 0;
    for (let t = 1; t <= bondYears; t++) {
      const cf = t === bondYears ? coupon + bondFace : coupon;
      const pv = cf / (1 + y) ** t;
      pvTotal += pv;
      pvWeighted += t * pv;
    }
    const macaulay = pvTotal > 0 ? pvWeighted / pvTotal : bondYears;
    const modDuration = macaulay / (1 + y);
    const rungs = ["3M", "6M", "1Y", "2Y", "5Y", "10Y"].map((tenor) => {
      const alloc = ladderCap / 6;
      const yld = treasuryYields[tenor] ?? 4.3;
      return { tenor, alloc, yield_pct: yld, annual_income: alloc * (yld / 100) };
    });
    const ladderAvgYield = rungs.reduce((a, b) => a + b.yield_pct, 0) / rungs.length;
    const ladderAnnualIncome = rungs.reduce((a, b) => a + b.annual_income, 0);
    return { ytm, macaulay, modDuration, rungs, ladderAvgYield, ladderAnnualIncome };
  }, [bondFace, bondPrice, bondCouponPct, bondYears, ladderCap, treasuryYields]);

  const activeSummaryText = useMemo(() => {
    switch (search.tab) {
      case "mt5":
        return `MT5 ${mt5Symbol}: Lot ${mt5Calc.lots.toFixed(2)} | Risk ${formatUsd(mt5Calc.riskUsd)} | Margin ${formatUsd(mt5Calc.marginUsd)} | R:R 1:${mt5Calc.rr.toFixed(2)}`;
      case "dividend":
        return `DRIP ${divYears}Y: Cap ${formatUsd(divCalc.capDrip)} | Net ${formatUsd(divCalc.monthlyNet)}/mo`;
      case "compound":
        return `DCA ${compYears}Y: Nominal ${formatUsd(compCalc.last.nominal)} | Real(CPI) ${formatUsd(compCalc.last.real)}`;
      case "neutral":
        return `Dollar-Neutral: Leg A ${formatUsd(dnCalc.legAUsd)} (${dnCalc.qtyA.toFixed(1)} sh) | Leg B ${formatUsd(dnCalc.legBUsd)} (${dnCalc.qtyB.toFixed(1)} sh)`;
      case "kelly":
        return `Kelly: Full ${kellyCalc.fullKelly.toFixed(1)}% | Half ${kellyCalc.halfKelly.toFixed(1)}% | RoR ${kellyCalc.rorPct.toFixed(2)}%`;
      case "crypto":
        return `Crypto ${crSide} ${crLev}x: Liq ${formatUsd(crCalc.liqPrice)} | Net PnL ${formatUsd(crCalc.netPnl)} (${crCalc.roePct.toFixed(1)}%)`;
      case "fx":
        return `FX ${fxAmount} ${fxFrom} = ${formatUsd(fxAmount / (fxRates[fxFrom] || 1))}`;
      case "bonds":
        return `Bond YTM ${bondCalc.ytm.toFixed(2)}% | ModDur ${bondCalc.modDuration.toFixed(2)}y | Ladder Income ${formatUsd(bondCalc.ladderAnnualIncome)}/yr`;
    }
  }, [search.tab, mt5Symbol, mt5Calc, divYears, divCalc, compYears, compCalc, dnCalc, kellyCalc, crSide, crLev, crCalc, fxAmount, fxFrom, fxRates, bondCalc]);

  const getActiveParams = useCallback((): Record<string, unknown> => {
    switch (search.tab) {
      case "mt5":
        return { mt5AccountId, mt5Currency, mt5Balance, mt5Symbol, mt5Entry, mt5Sl, mt5Tp, mt5RiskPct, mt5Leverage };
      case "dividend":
        return { divCap, divYield, divTax, divYears, divGrowth };
      case "compound":
        return { compStart, compMonthly, compRate, compYears };
      case "neutral":
        return { dnCapital, dnPriceA, dnPriceB, dnBeta, dnVolA, dnVolB };
      case "kelly":
        return { kellyWinRate, kellyPayoff, kellyDdLimit };
      case "crypto":
        return { crSide, crMode, crEntry, crExit, crMargin, crLev, crFeePct };
      case "fx":
        return { fxAmount, fxFrom };
      case "bonds":
        return { bondFace, bondPrice, bondCouponPct, bondYears, ladderCap };
    }
  }, [
    search.tab, mt5AccountId, mt5Currency, mt5Balance, mt5Symbol, mt5Entry, mt5Sl, mt5Tp, mt5RiskPct, mt5Leverage,
    divCap, divYield, divTax, divYears, divGrowth,
    compStart, compMonthly, compRate, compYears,
    dnCapital, dnPriceA, dnPriceB, dnBeta, dnVolA, dnVolB,
    kellyWinRate, kellyPayoff, kellyDdLimit,
    crSide, crMode, crEntry, crExit, crMargin, crLev, crFeePct,
    fxAmount, fxFrom,
    bondFace, bondPrice, bondCouponPct, bondYears, ladderCap,
  ]);

  const applyPresetParams = useCallback(
    (preset: ServerCalculatorPreset) => {
      const p = preset.params_json || {};
      const num = (k: string, fb: number) => (typeof p[k] === "number" && Number.isFinite(p[k] as number) ? (p[k] as number) : fb);
      const str = (k: string, fb: string) => (typeof p[k] === "string" ? (p[k] as string) : fb);
      switch (preset.calculator_id) {
        case "mt5":
          setMt5AccountId(str("mt5AccountId", mt5AccountId));
          setMt5Currency(p.mt5Currency === "USC" ? "USC" : "USD");
          setMt5Balance(num("mt5Balance", mt5Balance));
          setMt5Symbol(str("mt5Symbol", mt5Symbol));
          setMt5Entry(num("mt5Entry", mt5Entry));
          setMt5Sl(num("mt5Sl", mt5Sl));
          setMt5Tp(num("mt5Tp", mt5Tp));
          setMt5RiskPct(num("mt5RiskPct", mt5RiskPct));
          setMt5Leverage(num("mt5Leverage", mt5Leverage));
          break;
        case "dividend":
          setDivCap(num("divCap", divCap));
          setDivYield(num("divYield", divYield));
          setDivTax(num("divTax", divTax));
          setDivYears(num("divYears", divYears));
          setDivGrowth(num("divGrowth", divGrowth));
          break;
        case "compound":
          setCompStart(num("compStart", compStart));
          setCompMonthly(num("compMonthly", compMonthly));
          setCompRate(num("compRate", compRate));
          setCompYears(num("compYears", compYears));
          break;
        case "neutral":
          setDnCapital(num("dnCapital", dnCapital));
          setDnPriceA(num("dnPriceA", dnPriceA));
          setDnPriceB(num("dnPriceB", dnPriceB));
          setDnBeta(num("dnBeta", dnBeta));
          setDnVolA(num("dnVolA", dnVolA));
          setDnVolB(num("dnVolB", dnVolB));
          break;
        case "kelly":
          setKellyWinRate(num("kellyWinRate", num("kWinRate", kellyWinRate)));
          setKellyPayoff(num("kellyPayoff", kellyPayoff));
          setKellyDdLimit(num("kellyDdLimit", kellyDdLimit));
          break;
        case "crypto":
          setCrSide(p.crSide === "SHORT" ? "SHORT" : "LONG");
          setCrMode(p.crMode === "CROSS" ? "CROSS" : "ISOLATED");
          setCrEntry(num("crEntry", crEntry));
          setCrExit(num("crExit", crExit));
          setCrMargin(num("crMargin", crMargin));
          setCrLev(num("crLev", crLev));
          setCrFeePct(num("crFeePct", crFeePct));
          break;
        case "fx":
          setFxAmount(num("fxAmount", fxAmount));
          setFxFrom(str("fxFrom", fxFrom));
          break;
        case "bonds":
          setBondFace(num("bondFace", bondFace));
          setBondPrice(num("bondPrice", bondPrice));
          setBondCouponPct(num("bondCouponPct", bondCouponPct));
          setBondYears(num("bondYears", bondYears));
          setLadderCap(num("ladderCap", ladderCap));
          break;
      }
      soundEngine.play("levelClick");
      notify.success("Пресет применён", preset.name);
    },
    [
      mt5AccountId, mt5Balance, mt5Symbol, mt5Entry, mt5Sl, mt5Tp, mt5RiskPct, mt5Leverage,
      divCap, divYield, divTax, divYears, divGrowth,
      compStart, compMonthly, compRate, compYears,
      dnCapital, dnPriceA, dnPriceB, dnBeta, dnVolA, dnVolB,
      kellyWinRate, kellyPayoff, kellyDdLimit,
      crEntry, crExit, crMargin, crLev, crFeePct,
      fxAmount, fxFrom,
      bondFace, bondPrice, bondCouponPct, bondYears, ladderCap,
    ],
  );

  const savePreset = useCallback(
    async (customName?: string) => {
      const title = (customName ?? presetNameInput).trim() || `Пресет ${search.tab.toUpperCase()} (${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })})`;
      setPresetBusy(true);
      try {
        const created = await apiRequest<ServerCalculatorPreset>("/calculators/presets", {
          method: "POST",
          body: JSON.stringify({
            calculator_id: search.tab,
            name: title,
            params_json: getActiveParams(),
          }),
        });
        setPresets((prev) => [created, ...prev]);
        setPresetNameInput("");
        soundEngine.play("settingsSaved");
        notify.success("Пресет сохранён на сервере", created.name);
      } catch (err) {
        notify.error("Ошибка сохранения пресета", err instanceof Error ? err.message : String(err));
      } finally {
        setPresetBusy(false);
      }
    },
    [presetNameInput, search.tab, getActiveParams],
  );

  const updatePreset = useCallback(
    async (id: string, nextName: string, overwriteParams: boolean) => {
      setPresetBusy(true);
      try {
        const updated = await apiRequest<ServerCalculatorPreset>(`/calculators/presets/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify({
            name: nextName.trim() || undefined,
            params_json: overwriteParams ? getActiveParams() : undefined,
          }),
        });
        setPresets((prev) => prev.map((p) => (p.id === id ? updated : p)));
        setEditingPresetId(null);
        soundEngine.play("settingsSaved");
        notify.success("Пресет обновлён", updated.name);
      } catch (err) {
        notify.error("Ошибка обновления пресета", err instanceof Error ? err.message : String(err));
      } finally {
        setPresetBusy(false);
      }
    },
    [getActiveParams],
  );

  const deletePreset = useCallback(async (id: string, name: string) => {
    setPresetBusy(true);
    try {
      await apiRequest(`/calculators/presets/${encodeURIComponent(id)}`, { method: "DELETE" });
      setPresets((prev) => prev.filter((p) => p.id !== id));
      soundEngine.play("entityDeleted");
      notify.info("Пресет удалён", name);
    } catch (err) {
      notify.error("Ошибка удаления пресета", err instanceof Error ? err.message : String(err));
    } finally {
      setPresetBusy(false);
    }
  }, []);

  return (
    <div
      className="space-y-2"
      onContextMenu={(e) =>
        openMenu(
          e,
          buildCalculatorContextMenu({
            resultText: activeSummaryText,
            symbol: search.tab === "mt5" ? mt5Symbol : undefined,
            navigate: (to) => void navigate({ to: to as never }),
            onSavePreset: () => void savePreset(),
          }),
        )
      }
    >
      <PageHeader
        title="Центр калькуляторов"
        badge="8 живых авто-калькуляторов · /ws/market + Frankfurter"
        aiEntityLabel={`Центр калькуляторов (${search.tab})`}
        actions={
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => copyResult("header", activeSummaryText)}
              className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              {copiedId === "header" ? <Check className="ht-copy-morph size-3.5 text-[var(--color-profit)]" /> : <Copy className="size-3.5" />}
              <span>{copiedId === "header" ? "Скопировано" : "Копировать расчёт"}</span>
            </button>
            <button
              type="button"
              disabled={presetBusy}
              onClick={() => void savePreset()}
              className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] disabled:opacity-50"
            >
              <Bookmark className="size-3.5 text-[var(--color-primary)]" />
              <span>Сохранить пресет</span>
            </button>
          </div>
        }
      />

      {/* 8-Calculator Selector Bar */}
      <div className="flex flex-wrap gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = search.tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => void navigate({ to: "/calculators", search: { tab: t.id }, replace: true })}
              className={`ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2 text-[11px] font-medium ${
                active
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Icon className="size-3.5" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Server-persisted «Мои пресеты» panel (PostgreSQL calculator_presets) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Мои пресеты ({presets.length}):
          </span>
          {presets.length === 0 ? (
            <span className="text-[11px] text-[var(--text-secondary)]">Нет сохранённых пресетов для этого калькулятора</span>
          ) : (
            presets.map((p) => (
              <div
                key={p.id}
                className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 text-[11px]"
              >
                {editingPresetId === p.id ? (
                  <>
                    <input
                      type="text"
                      value={editingPresetName}
                      onChange={(e) => setEditingPresetName(e.target.value)}
                      className="h-5 w-28 rounded-[2px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-1 text-[11px] text-[var(--text-primary)] outline-none"
                    />
                    <button
                      type="button"
                      disabled={presetBusy}
                      onClick={() => void updatePreset(p.id, editingPresetName, true)}
                      className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-[var(--color-profit)] hover:underline"
                      title="Сохранить имя и текущие значения полей"
                    >
                      <Save className="size-3" />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => applyPresetParams(p)}
                      className="font-medium text-[var(--text-primary)] hover:text-[var(--color-primary)]"
                      title="Применить пресет"
                    >
                      {p.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingPresetId(p.id);
                        setEditingPresetName(p.name);
                      }}
                      className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      title="Переименовать / перезаписать текущими полями"
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      type="button"
                      disabled={presetBusy}
                      onClick={() => void deletePreset(p.id, p.name)}
                      className="text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                      title="Удалить пресет"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </>
                )}
              </div>
            ))
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void savePreset();
          }}
          className="flex items-center gap-1.5"
        >
          <input
            type="text"
            value={presetNameInput}
            onChange={(e) => setPresetNameInput(e.target.value)}
            placeholder="Название пресета…"
            className="h-6 w-40 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <button
            type="submit"
            disabled={presetBusy}
            className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2 text-[11px] font-medium text-white disabled:opacity-50"
          >
            <Bookmark className="size-3" />
            <span>Сохранить</span>
          </button>
        </form>
      </div>

      {/* 1. MT5 Position Size & Risk */}
      {search.tab === "mt5" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <div className="col-span-2">
              <span className="mb-1 block text-[10.5px] text-[var(--text-secondary)]">Счёт MT5 (авто-подстановка баланса USC ÷ 100)</span>
              <DropSelect
                value={mt5AccountId}
                onValueChange={(val) => {
                  setMt5AccountId(val);
                  const found = accounts.find((a) => a.id === val);
                  if (found) {
                    setMt5Balance(found.balance);
                    setMt5Currency(found.currency === "USC" ? "USC" : "USD");
                  }
                }}
                options={[
                  { value: "manual", label: "Ручной ввод баланса" },
                  ...accounts.map((a) => ({ value: a.id, label: `${a.label} — ${a.balance.toLocaleString()}` })),
                ]}
              />
            </div>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Баланс ({mt5Currency})</span>
              <input type="number" value={mt5Balance} onChange={(e) => setMt5Balance(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
            <div className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Валюта счёта</span>
              <div className="flex gap-1">
                {(["USD", "USC"] as const).map((c) => (
                  <button key={c} type="button" onClick={() => setMt5Currency(c)} className={`h-[var(--control-sm)] flex-1 rounded-[4px] border font-mono text-[11px] ${mt5Currency === c ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)]"}`}>{c}</button>
                ))}
              </div>
            </div>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Тикер</span>
              <input value={mt5Symbol} onChange={(e) => setMt5Symbol(e.target.value.toUpperCase())} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Риск на сделку (%)</span>
              <input type="number" step="0.25" value={mt5RiskPct} onChange={(e) => setMt5RiskPct(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Цена входа</span>
              <input type="number" step="0.1" value={mt5Entry} onChange={(e) => setMt5Entry(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Stop Loss</span>
              <input type="number" step="0.1" value={mt5Sl} onChange={(e) => setMt5Sl(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Take Profit</span>
              <input type="number" step="0.1" value={mt5Tp} onChange={(e) => setMt5Tp(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Плечо (1:N)</span>
              <input type="number" value={mt5Leverage} onChange={(e) => setMt5Leverage(Math.max(1, Number(e.target.value) || 1))} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" />
            </label>
          </div>
          <div className="flex flex-col gap-2 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]">
              <span className="font-medium text-[var(--text-primary)]">
                Результат расчёта · <span className="font-mono">{mt5Symbol}</span>
              </span>
              {mt5AccountId === "manual" ? (
                <span className="rounded-[2px] border border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-warning)]">
                  Ручной сценарий · баланс и цены заданы вручную
                </span>
              ) : (
                <span className="rounded-[2px] border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-profit)]">
                  Счёт MT5 · шаг лота {mt5Calc.lotStep}
                </span>
              )}
            </div>

            {/* Primary Hero Pair: Calculated Volume & Actual Monetary Risk */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-[4px] border border-[var(--color-primary)]/50 bg-[var(--bg-surface)] p-3.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">Расчётный объём</div>
                <div className="mt-1 font-mono text-[26px] font-bold leading-tight text-[var(--color-primary)] tabular-nums">
                  {mt5Calc.lots.toFixed(2)} <span className="text-[13px] font-semibold text-[var(--text-secondary)]">lot</span>
                </div>
                <div className="mt-1 font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                  До округления: {mt5Calc.rawLots.toFixed(4)} · шаг брокера {mt5Calc.lotStep}
                </div>
              </div>

              <div className="rounded-[4px] border border-[var(--color-loss)]/40 bg-[var(--bg-surface)] p-3.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">Фактический денежный риск</div>
                <div className="mt-1 font-mono text-[26px] font-bold leading-tight text-[var(--color-loss)] tabular-nums">
                  {formatUsd(mt5Calc.riskUsd)}
                </div>
                <div className="mt-1 font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                  {mt5Calc.actualRiskPct.toFixed(2)}% от баланса (целевой: {formatUsd(mt5Calc.targetRiskUsd)})
                </div>
              </div>
            </div>

            {/* Secondary Metrics */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { label: "Потенциал TP ($)", val: formatUsd(mt5Calc.rewardUsd), cls: "text-[var(--color-profit)]" },
                { label: "Соотношение R:R", val: `1 : ${mt5Calc.rr.toFixed(2)}`, cls: "text-[var(--text-primary)]" },
                { label: "Требуемая маржа", val: formatUsd(mt5Calc.marginUsd), cls: "text-[var(--text-primary)]" },
                { label: "Баланс (USD)", val: formatUsd(mt5Calc.balUsd), cls: "text-[var(--text-secondary)]" },
              ].map((k) => (
                <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">{k.label}</div>
                  <div className={`mt-0.5 font-mono text-[14px] font-semibold tabular-nums ${k.cls}`}>{k.val}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {/* 2. Quick Dividend / DRIP */}
      {search.tab === "dividend" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Капитал ($)</span><input type="number" value={divCap} onChange={(e) => setDivCap(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Yield (%)</span><input type="number" step="0.1" value={divYield} onChange={(e) => setDivYield(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Налог (%)</span><input type="number" value={divTax} onChange={(e) => setDivTax(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Рост див. (%/год)</span><input type="number" step="0.5" value={divGrowth} onChange={(e) => setDivGrowth(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="col-span-2 space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Горизонт ({divYears} лет)</span><input type="range" min={1} max={30} value={divYears} onChange={(e) => setDivYears(Number(e.target.value))} className="w-full accent-[var(--color-primary)]" /></label>
            <button type="button" onClick={() => void navigate({ to: "/dividends", search: { tab: "calc" } as never })} className="ht-pressable col-span-2 inline-flex h-8 items-center justify-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] text-[11.5px] font-medium text-white">
              <span>Открыть полный дивидендный терминал (/dividends)</span>
              <ExternalLink className="size-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:col-span-7">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Доход в месяц (чистыми)</div><div className="font-mono text-[18px] font-bold text-[var(--color-profit)]">{formatUsd(divCalc.monthlyNet)}</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Доход в год (чистыми)</div><div className="font-mono text-[18px] font-bold text-[var(--color-profit)]">{formatUsd(divCalc.annualNet)}</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Капитал через {divYears} лет (DRIP)</div><div className="font-mono text-[18px] font-bold text-[var(--text-primary)]">{formatUsd(divCalc.capDrip)}</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Чистый доход в год через {divYears} лет</div><div className="font-mono text-[18px] font-bold text-[var(--color-primary)]">{formatUsd(divCalc.futureAnnualNet)}</div></div>
          </div>
        </div>
      ) : null}

      {/* 3. Compound Interest / DCA / CPI */}
      {search.tab === "compound" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Стартовый капитал ($)</span><input type="number" value={compStart} onChange={(e) => setCompStart(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Ежемесячный взнос DCA ($)</span><input type="number" value={compMonthly} onChange={(e) => setCompMonthly(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Доходность (%/год)</span><input type="number" step="0.5" value={compRate} onChange={(e) => setCompRate(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Инфляция FRED CPI (%/год)</span><input type="number" step="0.1" value={cpiPct} onChange={(e) => setCpiPct(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Срок ({compYears} лет)</span><input type="range" min={1} max={35} value={compYears} onChange={(e) => setCompYears(Number(e.target.value))} className="w-full accent-[var(--color-primary)]" /></label>
          </div>
          <div className="space-y-2 lg:col-span-8">
            <div className="grid grid-cols-3 gap-1.5">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"><div className="text-[10px] text-[var(--text-secondary)]">Номинальный капитал</div><div className="font-mono text-[16px] font-bold text-[var(--color-profit)]">{formatUsd(compCalc.last.nominal)}</div></div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"><div className="text-[10px] text-[var(--text-secondary)]">Реальный (с учётом CPI)</div><div className="font-mono text-[16px] font-bold text-[var(--color-primary)]">{formatUsd(compCalc.last.real)}</div></div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"><div className="text-[10px] text-[var(--text-secondary)]">Всего внесено</div><div className="font-mono text-[16px] font-bold text-[var(--text-primary)]">{formatUsd(compCalc.last.contributed)}</div></div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <EChartBox
                height={240}
                option={{
                  tooltip: { trigger: "axis" as const },
                  legend: { top: 0, right: 8, textStyle: { fontSize: 10 } },
                  xAxis: { type: "category" as const, data: compCalc.rows.map((r) => `Г${r.year}`) },
                  yAxis: { type: "value" as const, axisLabel: { formatter: (v: number) => `$${(v / 1000).toFixed(0)}k` } },
                  series: [
                    { name: "Номинал ($)", type: "line" as const, data: compCalc.rows.map((r) => r.nominal), lineStyle: { color: "#059669", width: 2 }, symbol: "none" },
                    { name: "Реальный CPI ($)", type: "line" as const, data: compCalc.rows.map((r) => r.real), lineStyle: { color: "#2563EB", width: 2 }, symbol: "none" },
                    { name: "Взносы ($)", type: "line" as const, data: compCalc.rows.map((r) => r.contributed), lineStyle: { color: "#64748B", type: "dashed" as const }, symbol: "none" },
                  ],
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* 4. Dollar-Neutral Stat-Arb */}
      {search.tab === "neutral" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <label className="col-span-2 space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Общий капитал пары ($)</span><input type="number" value={dnCapital} onChange={(e) => setDnCapital(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Цена Ноги A ($)</span><input type="number" value={dnPriceA} onChange={(e) => setDnPriceA(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Цена Ноги B ($)</span><input type="number" value={dnPriceB} onChange={(e) => setDnPriceB(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Hedge Ratio (β)</span><input type="number" step="0.05" value={dnBeta} onChange={(e) => setDnBeta(Number(e.target.value) || 0.1)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <div className="grid grid-cols-2 gap-1">
              <label className="space-y-0.5"><span className="text-[10px] text-[var(--text-secondary)]">Vol A %</span><input type="number" value={dnVolA} onChange={(e) => setDnVolA(Number(e.target.value) || 1)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 font-mono text-[11px]" /></label>
              <label className="space-y-0.5"><span className="text-[10px] text-[var(--text-secondary)]">Vol B %</span><input type="number" value={dnVolB} onChange={(e) => setDnVolB(Number(e.target.value) || 1)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 font-mono text-[11px]" /></label>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:col-span-7">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Нога A (Beta-Neutral)</div><div className="font-mono text-[16px] font-bold text-[var(--color-profit)]">{formatUsd(dnCalc.legAUsd)}</div><div className="font-mono text-[11px] text-[var(--text-secondary)]">{dnCalc.qtyA.toFixed(2)} ед.</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Нога B (Beta-Neutral)</div><div className="font-mono text-[16px] font-bold text-[var(--color-loss)]">{formatUsd(dnCalc.legBUsd)}</div><div className="font-mono text-[11px] text-[var(--text-secondary)]">{dnCalc.qtyB.toFixed(2)} ед.</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Нога A (Vol-Adjusted)</div><div className="font-mono text-[16px] font-bold text-[var(--text-primary)]">{formatUsd(dnCalc.volAdjAUsd)}</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Нога B (Vol-Adjusted)</div><div className="font-mono text-[16px] font-bold text-[var(--text-primary)]">{formatUsd(dnCalc.volAdjBUsd)}</div></div>
          </div>
        </div>
      ) : null}

      {/* 5. Kelly / Half-Kelly & Risk of Ruin */}
      {search.tab === "kelly" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Win Rate (%)</span><input type="number" step="1" value={kellyWinRate} onChange={(e) => setKellyWinRate(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Avg Win / Avg Loss (Payoff Ratio)</span><input type="number" step="0.1" value={kellyPayoff} onChange={(e) => setKellyPayoff(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="block space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Порог просадки / Ruin DD (%)</span><input type="number" step="1" value={kellyDdLimit} onChange={(e) => setKellyDdLimit(Number(e.target.value) || 1)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:col-span-7">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Full Kelly (%)</div><div className="font-mono text-[18px] font-bold text-[var(--color-warning)]">{kellyCalc.fullKelly.toFixed(2)}%</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Half-Kelly (Рекомендуемо)</div><div className="font-mono text-[18px] font-bold text-[var(--color-profit)]">{kellyCalc.halfKelly.toFixed(2)}%</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Quarter-Kelly (Консерв.)</div><div className="font-mono text-[18px] font-bold text-[var(--color-primary)]">{kellyCalc.quarterKelly.toFixed(2)}%</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Risk of Ruin (вероятность DD {kellyDdLimit}%)</div><div className={`font-mono text-[18px] font-bold ${kellyCalc.rorPct > 5 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"}`}>{kellyCalc.rorPct.toFixed(2)}%</div></div>
          </div>
        </div>
      ) : null}

      {/* 6. Crypto Futures Margin & Liquidation */}
      {search.tab === "crypto" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <div className="flex gap-1">
              {(["LONG", "SHORT"] as const).map((s) => (
                <button key={s} type="button" onClick={() => setCrSide(s)} className={`h-[var(--control-sm)] flex-1 rounded-[4px] border font-mono text-[11px] font-semibold ${crSide === s ? (s === "LONG" ? "border-[var(--color-profit)] bg-[var(--color-profit)] text-white" : "border-[var(--color-loss)] bg-[var(--color-loss)] text-white") : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)]"}`}>{s}</button>
              ))}
            </div>
            <div className="flex gap-1">
              {(["ISOLATED", "CROSS"] as const).map((m) => (
                <button key={m} type="button" onClick={() => setCrMode(m)} className={`h-[var(--control-sm)] flex-1 rounded-[4px] border font-mono text-[11px] ${crMode === m ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)]"}`}>{m}</button>
              ))}
            </div>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Цена входа ($)</span><input type="number" value={crEntry} onChange={(e) => setCrEntry(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Целевая цена ($)</span><input type="number" value={crExit} onChange={(e) => setCrExit(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Маржа ($)</span><input type="number" value={crMargin} onChange={(e) => setCrMargin(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Плечо (x)</span><input type="number" min={1} max={125} value={crLev} onChange={(e) => setCrLev(Math.max(1, Number(e.target.value) || 1))} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="col-span-2 space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Комиссия Taker (%)</span><input type="number" step="0.01" value={crFeePct} onChange={(e) => setCrFeePct(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:col-span-7">
            <div className="rounded-[4px] border border-[var(--color-loss)]/40 bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Liquidation Price ($)</div><div className="font-mono text-[18px] font-bold text-[var(--color-loss)]">{formatUsd(crCalc.liqPrice)}</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Чистый PnL / ROE %</div><div className={`font-mono text-[18px] font-bold ${crCalc.netPnl >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>{formatUsd(crCalc.netPnl)} ({crCalc.roePct >= 0 ? "+" : ""}{crCalc.roePct.toFixed(1)}%)</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Объём позиции (Notional)</div><div className="font-mono text-[16px] font-bold text-[var(--text-primary)]">{formatUsd(crCalc.notional)} ({crCalc.qty.toFixed(4)})</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"><div className="text-[10.5px] text-[var(--text-secondary)]">Комиссии (вход + выход)</div><div className="font-mono text-[16px] font-bold text-[var(--text-secondary)]">{formatUsd(crCalc.fees)}</div></div>
          </div>
        </div>
      ) : null}

      {/* 7. Multi-Currency Converter (Frankfurter + Crypto) */}
      {search.tab === "fx" ? (
        <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Сумма</span>
              <input type="number" value={fxAmount} onChange={(e) => setFxAmount(Number(e.target.value) || 0)} className="h-8 w-44 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[13px] font-semibold" />
            </label>
            <div className="w-36">
              <span className="mb-0.5 block text-[10.5px] text-[var(--text-secondary)]">Базовая валюта</span>
              <DropSelect
                value={fxFrom}
                onValueChange={setFxFrom}
                options={Object.keys(fxRates).map((c) => ({ value: c, label: c }))}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {fxConverted.map((row) => (
              <div key={row.code} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                <div className="font-mono text-[10.5px] font-semibold text-[var(--text-secondary)]">{row.code}</div>
                <div className="font-mono text-[15px] font-bold text-[var(--text-primary)] tabular-nums">
                  {row.amount < 1 ? row.amount.toFixed(6) : row.amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* 8. Bond YTM, Modified Duration & US Treasury Ladder */}
      {search.tab === "bonds" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Номинал ($)</span><input type="number" value={bondFace} onChange={(e) => setBondFace(Number(e.target.value) || 100)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Рыночная цена ($)</span><input type="number" value={bondPrice} onChange={(e) => setBondPrice(Number(e.target.value) || 100)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Купон (% годовых)</span><input type="number" step="0.1" value={bondCouponPct} onChange={(e) => setBondCouponPct(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Лет до погашения</span><input type="number" min={1} max={30} value={bondYears} onChange={(e) => setBondYears(Math.max(1, Number(e.target.value) || 1))} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <label className="col-span-2 space-y-0.5"><span className="text-[10.5px] text-[var(--text-secondary)]">Капитал «Лестницы US Treasuries» ($)</span><input type="number" step={5000} value={ladderCap} onChange={(e) => setLadderCap(Number(e.target.value) || 0)} className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]" /></label>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2"><div className="text-[10px] text-[var(--text-secondary)]">YTM (%)</div><div className="font-mono text-[15px] font-bold text-[var(--color-profit)]">{bondCalc.ytm.toFixed(2)}%</div></div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2"><div className="text-[10px] text-[var(--text-secondary)]">Mod. Duration</div><div className="font-mono text-[15px] font-bold text-[var(--color-primary)]">{bondCalc.modDuration.toFixed(2)} лет</div></div>
          </div>

          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
            <div className="mb-2 flex items-center justify-between text-[12px] font-semibold text-[var(--text-primary)]">
              <span>Лестница US Treasuries (3M / 6M / 1Y / 2Y / 5Y / 10Y)</span>
              <span className="font-mono text-[11px] text-[var(--color-profit)]">
                Ср. доходность {bondCalc.ladderAvgYield.toFixed(2)}% · {formatUsd(bondCalc.ladderAnnualIncome)}/год
              </span>
            </div>
            <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
              <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-1 text-left">Срок</th>
                  <th className="py-1">Аллокация ($)</th>
                  <th className="py-1">Доходность (Treasury)</th>
                  <th className="py-1">Годовой купон ($)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {bondCalc.rungs.map((r) => (
                  <tr key={r.tenor} className="hover:bg-[var(--bg-toolbar)]">
                    <td className="py-1.5 text-left font-bold text-[var(--text-primary)]">UST {r.tenor}</td>
                    <td className="py-1.5">{formatUsd(r.alloc)}</td>
                    <td className="py-1.5 text-[var(--color-profit)]">{r.yield_pct.toFixed(2)}%</td>
                    <td className="py-1.5 font-semibold">{formatUsd(r.annual_income)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {contextMenuNode}
    </div>
  );
}
