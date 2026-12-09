import { Globe, ShieldAlert } from "lucide-react";

import { SplitViewInspector } from "@/components/core";

export interface CountryDossierData {
  iso3: string;
  iso2: string;
  name: string;
  lat: number;
  lon: number;
  gdp_b: number;
  gdp_yoy_pct: number;
  gdp_per_capita: number;
  population_m: number;
  unemployment_pct: number;
  cpi_pct: number;
  policy_rate_pct: number;
  public_debt_gdp_pct: number;
  public_debt_b: number;
  external_debt_b: number;
  private_credit_gdp_pct: number;
  budget_balance_gdp_pct: number;
  current_account_gdp_pct: number;
  fx_reserves_b: number;
  gold_reserves_t: number;
  oil_reserves_bb: number;
  oil_production_mbd: number;
  gas_reserves_tcm: number;
  minerals: {
    gold_t: number;
    silver_t: number;
    copper_mt: number;
    lithium_mt: number;
  };
  us_treasury_tic_b: number;
  sanctioned_entities_count: number;
  markets: {
    fx: string;
    index: string;
    bond: string;
  };
}

export function BmapCountryDrawer({
  country,
  onClose,
  onOpenSymbol,
}: {
  country: CountryDossierData | null;
  onClose: () => void;
  onOpenSymbol: (symbol: string) => void;
}) {
  return (
    <SplitViewInspector
      open={Boolean(country)}
      onClose={onClose}
      title={country ? `Досье страны: ${country.name}` : "Досье страны"}
      badge={country?.iso3}
      subtitle="World Bank · IMF · BIS · EIA · USGS · TIC"
      icon={<Globe className="size-4" />}
      assetSymbol={country?.markets.index}
      className="z-20 rounded-none border-y-0 border-r-0 lg:w-[380px]"
      bodyClassName="space-y-3 text-xs"
    >
      {country ? (
        <>
          {/* 1. Macro & Demography */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              1. Макроэкономика и Демография
            </div>
            <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
              <span className="text-[var(--text-secondary)]">ВВП номинальный</span>
              <span className="text-right font-mono font-semibold tabular-nums">
                ${country.gdp_b.toLocaleString("en-US")}B
              </span>
              <span className="text-[var(--text-secondary)]">Рост ВВП YoY</span>
              <span
                className={`text-right font-mono font-semibold tabular-nums ${
                  country.gdp_yoy_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                }`}
              >
                {country.gdp_yoy_pct >= 0 ? "+" : ""}
                {country.gdp_yoy_pct.toFixed(1)}%
              </span>
              <span className="text-[var(--text-secondary)]">ВВП на душу населения</span>
              <span className="text-right font-mono tabular-nums">${country.gdp_per_capita.toLocaleString("en-US")}</span>
              <span className="text-[var(--text-secondary)]">Население</span>
              <span className="text-right font-mono tabular-nums">{country.population_m.toFixed(1)} млн</span>
              <span className="text-[var(--text-secondary)]">Инфляция CPI / Безработица</span>
              <span className="text-right font-mono tabular-nums">
                {country.cpi_pct}% / {country.unemployment_pct}%
              </span>
              <span className="text-[var(--text-secondary)]">Ключевая ставка ЦБ (BIS)</span>
              <span className="text-right font-mono font-semibold tabular-nums">{country.policy_rate_pct.toFixed(2)}%</span>
            </div>
          </div>

          {/* 2. Debt & Credit Cycle */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              2. Долги и Кредитный цикл
            </div>
            <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
              <span className="text-[var(--text-secondary)]">Госдолг (% ВВП / $)</span>
              <span className="text-right font-mono font-semibold tabular-nums">
                {country.public_debt_gdp_pct}% (${country.public_debt_b}B)
              </span>
              <span className="text-[var(--text-secondary)]">Внешний долг</span>
              <span className="text-right font-mono tabular-nums">${country.external_debt_b.toLocaleString("en-US")}B</span>
              <span className="text-[var(--text-secondary)]">Кредит частн. сектору</span>
              <span className="text-right font-mono tabular-nums">{country.private_credit_gdp_pct}% ВВП</span>
              <span className="text-[var(--text-secondary)]">Бюджет / Счёт тек. операций</span>
              <span className="text-right font-mono tabular-nums">
                {country.budget_balance_gdp_pct}% / {country.current_account_gdp_pct}%
              </span>
              <span className="text-[var(--text-secondary)]">Владение US Treasuries (TIC)</span>
              <span className="text-right font-mono font-semibold tabular-nums">${country.us_treasury_tic_b.toFixed(1)}B</span>
            </div>
          </div>

          {/* 3. Reserves & Natural Resources */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              3. Резервы, Нефть и Критические минералы (EIA / USGS)
            </div>
            <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
              <span className="text-[var(--text-secondary)]">ЗВР / Золото ЦБ</span>
              <span className="text-right font-mono font-semibold tabular-nums">
                ${country.fx_reserves_b}B / {country.gold_reserves_t} т
              </span>
              <span className="text-[var(--text-secondary)]">Запасы нефти (доказанные)</span>
              <span className="text-right font-mono tabular-nums">{country.oil_reserves_bb} млрд барр.</span>
              <span className="text-[var(--text-secondary)]">Добыча нефти / Запасы газа</span>
              <span className="text-right font-mono tabular-nums">
                {country.oil_production_mbd}M б/д · {country.gas_reserves_tcm} трлн м³
              </span>
              <span className="text-[var(--text-secondary)]">Запасы: Золото / Серебро</span>
              <span className="text-right font-mono tabular-nums">
                {country.minerals.gold_t} т / {country.minerals.silver_t} т
              </span>
              <span className="text-[var(--text-secondary)]">Запасы: Медь / Литий</span>
              <span className="text-right font-mono tabular-nums">
                {country.minerals.copper_mt} Мт / {country.minerals.lithium_mt} Мт
              </span>
            </div>
          </div>

          {/* 4. Sanctions & Linked Markets */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              4. Санкции и Связанные рынки
            </div>
            <div className="mb-2 flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1 text-[var(--text-secondary)]">
                <ShieldAlert
                  className={`h-3.5 w-3.5 ${
                    country.sanctioned_entities_count > 0 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"
                  }`}
                />
                Объектов под санкциями
              </span>
              <span
                className={`font-mono font-semibold tabular-nums ${
                  country.sanctioned_entities_count > 0 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"
                }`}
              >
                {country.sanctioned_entities_count}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: `FX: ${country.markets.fx}`, sym: country.markets.fx },
                { label: `Индекс: ${country.markets.index}`, sym: country.markets.index },
                { label: `Облигации: ${country.markets.bond}`, sym: country.markets.bond },
              ].map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => onOpenSymbol(chip.sym)}
                  className="rounded-[3px] border border-[var(--color-primary)]/40 bg-[var(--color-primary)]/10 px-2 py-1 font-mono text-[10px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
        </>
      ) : null}
    </SplitViewInspector>
  );
}
