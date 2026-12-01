import { ShieldAlert, X } from "lucide-react";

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
  if (!country) return null;

  return (
    <aside className="fixed right-0 top-12 bottom-0 z-40 w-[380px] max-w-[95vw] overflow-y-auto border-l border-border bg-card p-3.5 text-xs">
      <div className="flex items-start justify-between border-b border-border pb-2.5">
        <div>
          <div className="flex items-center gap-2">
            <span className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold">
              {country.iso3}
            </span>
            <h3 className="text-sm font-semibold text-foreground">Досье страны: {country.name}</h3>
          </div>
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            World Bank · IMF DataMapper · BIS · EIA · USGS Minerals · U.S. Treasury TIC
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded border border-border p-1 text-muted-foreground hover:text-foreground"
          aria-label="Закрыть досье"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mt-3 space-y-3">
        {/* 1. Macro & Demography */}
        <div className="rounded border border-border bg-background p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            1. Макроэкономика и Демография
          </div>
          <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
            <span className="text-muted-foreground">ВВП номинальный</span>
            <span className="text-right font-mono font-semibold tabular-nums">${country.gdp_b.toLocaleString("en-US")}B</span>
            <span className="text-muted-foreground">Рост ВВП YoY</span>
            <span className={`text-right font-mono font-semibold tabular-nums ${country.gdp_yoy_pct >= 0 ? "text-emerald-500" : "text-red-500"}`}>
              {country.gdp_yoy_pct >= 0 ? "+" : ""}
              {country.gdp_yoy_pct.toFixed(1)}%
            </span>
            <span className="text-muted-foreground">ВВП на душу населения</span>
            <span className="text-right font-mono tabular-nums">${country.gdp_per_capita.toLocaleString("en-US")}</span>
            <span className="text-muted-foreground">Население</span>
            <span className="text-right font-mono tabular-nums">{country.population_m.toFixed(1)} млн</span>
            <span className="text-muted-foreground">Инфляция CPI / Безработица</span>
            <span className="text-right font-mono tabular-nums">{country.cpi_pct}% / {country.unemployment_pct}%</span>
            <span className="text-muted-foreground">Ключевая ставка ЦБ (BIS)</span>
            <span className="text-right font-mono font-semibold tabular-nums">{country.policy_rate_pct.toFixed(2)}%</span>
          </div>
        </div>

        {/* 2. Debt & Credit Cycle */}
        <div className="rounded border border-border bg-background p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            2. Долги и Кредитный цикл
          </div>
          <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
            <span className="text-muted-foreground">Госдолг (% ВВП / $)</span>
            <span className="text-right font-mono font-semibold tabular-nums">{country.public_debt_gdp_pct}% (${country.public_debt_b}B)</span>
            <span className="text-muted-foreground">Внешний долг</span>
            <span className="text-right font-mono tabular-nums">${country.external_debt_b.toLocaleString("en-US")}B</span>
            <span className="text-muted-foreground">Кредит частн. сектору</span>
            <span className="text-right font-mono tabular-nums">{country.private_credit_gdp_pct}% ВВП</span>
            <span className="text-muted-foreground">Бюджет / Счёт тек. операций</span>
            <span className="text-right font-mono tabular-nums">{country.budget_balance_gdp_pct}% / {country.current_account_gdp_pct}%</span>
            <span className="text-muted-foreground">Владение US Treasuries (TIC)</span>
            <span className="text-right font-mono font-semibold tabular-nums">${country.us_treasury_tic_b.toFixed(1)}B</span>
          </div>
        </div>

        {/* 3. Reserves & Natural Resources */}
        <div className="rounded border border-border bg-background p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            3. Резервы, Нефть и Критические минералы (EIA / USGS)
          </div>
          <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
            <span className="text-muted-foreground">ЗВР / Золото ЦБ</span>
            <span className="text-right font-mono font-semibold tabular-nums">${country.fx_reserves_b}B / {country.gold_reserves_t} т</span>
            <span className="text-muted-foreground">Запасы нефти (доказанные)</span>
            <span className="text-right font-mono tabular-nums">{country.oil_reserves_bb} млрд барр.</span>
            <span className="text-muted-foreground">Добыча нефти / Запасы газа</span>
            <span className="text-right font-mono tabular-nums">{country.oil_production_mbd}M б/д · {country.gas_reserves_tcm} трлн м³</span>
            <span className="text-muted-foreground">Запасы: Золото / Серебро</span>
            <span className="text-right font-mono tabular-nums">{country.minerals.gold_t} т / {country.minerals.silver_t} т</span>
            <span className="text-muted-foreground">Запасы: Медь / Литий</span>
            <span className="text-right font-mono tabular-nums">{country.minerals.copper_mt} Мт / {country.minerals.lithium_mt} Мт</span>
          </div>
        </div>

        {/* 4. Sanctions & Linked Markets */}
        <div className="rounded border border-border bg-background p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            4. Санкции и Связанные рынки
          </div>
          <div className="mb-2 flex items-center justify-between text-[11px]">
            <span className="flex items-center gap-1 text-muted-foreground">
              <ShieldAlert className={`h-3.5 w-3.5 ${country.sanctioned_entities_count > 0 ? "text-red-500" : "text-emerald-500"}`} />
              Объектов под санкциями
            </span>
            <span className={`font-mono font-semibold tabular-nums ${country.sanctioned_entities_count > 0 ? "text-red-500" : "text-emerald-500"}`}>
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
                className="rounded border border-primary/40 bg-primary/10 px-2 py-1 font-mono text-[10px] font-medium text-primary hover:bg-primary hover:text-primary-foreground"
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </aside>
  );
}
