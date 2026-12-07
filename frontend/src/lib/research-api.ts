import { apiRequest } from "@/framework/api-client";

// ---------------------------------------------------------------------------
// Block 1: Unified Selections, Market Explorer, Watchlists & Workspaces
// ---------------------------------------------------------------------------

export interface SelectionCounts {
  expected: number;
  priced: number;
  advancing: number;
  declining: number;
  unchanged: number;
  missing: number;
}

export interface SelectionCoverage {
  ratio: number;
  pct: number;
  status: "complete" | "partial" | "unpriced";
}

export interface SelectionMember {
  symbol: string;
  name: string;
  asset_class: string;
  sector: string;
  country: string;
  exchange: string;
  weight: number;
  beta: number;
  price: number | null;
  change_pct: number | null;
  volume: number | null;
  rvol: number | null;
  volatility_pct: number | null;
  is_priced: boolean;
  quote_source: string;
  quality_flags: string[];
}

export interface SelectionSnapshot {
  selection_id: string;
  name: string;
  version: number;
  parent_id: string | null;
  snapshot_id: string;
  as_of: string;
  source: string;
  filters: Record<string, unknown>;
  counts: SelectionCounts;
  coverage: SelectionCoverage;
  quality_flags: string[];
  members: SelectionMember[];
}

export interface SavedSelectionSummary {
  selection_id: string;
  name: string;
  version: number;
  parent_id: string | null;
  snapshot_id: string;
  as_of: string;
  source: string;
  filters: Record<string, unknown>;
  coverage: Record<string, unknown>;
  created_at: string | null;
}

export interface SelectionMapResponse {
  selection_id: string;
  name: string;
  version: number;
  snapshot_id: string;
  as_of: string;
  source: string;
  counts: SelectionCounts;
  coverage: SelectionCoverage;
  quality_flags: string[];
  tree: Array<{
    name: string;
    value: number;
    avg_change_pct: number | null;
    priced_count: number;
    total_count: number;
    children: Array<{
      name: string;
      full_name: string;
      symbol: string;
      sector: string;
      asset_class: string;
      value: number;
      price: number | null;
      change_pct: number | null;
      rvol: number | null;
      is_priced: boolean;
      quote_source: string;
    }>;
  }>;
}

export interface SelectionBreadthResponse {
  selection_id: string;
  name: string;
  version: number;
  snapshot_id: string;
  as_of: string;
  source: string;
  counts: SelectionCounts;
  coverage: SelectionCoverage;
  quality_flags: string[];
  summary: {
    ad_line: number;
    ad_ratio: number | null;
    pct_advancing: number | null;
    pct_declining: number | null;
  };
  matrix: Array<{
    group: string;
    expected: number;
    priced: number;
    advancing: number;
    declining: number;
    unchanged: number;
    missing: number;
    adv_pct: number | null;
    avg_change_pct: number | null;
    median_change_pct: number | null;
    dispersion_pct: number | null;
    coverage_pct: number;
  }>;
  scatter: Array<{
    symbol: string;
    name: string;
    sector: string;
    asset_class: string;
    x_change_pct: number | null;
    y_rvol: number | null;
    y_volatility_pct: number | null;
    size_weight: number;
    beta: number;
    price: number | null;
    is_priced: boolean;
    quote_source: string;
  }>;
}

export interface UserWatchlistItem {
  id: string;
  name: string;
  workspace_kind: "watchlist" | "theme_basket" | "workspace";
  description: string;
  selection_id: string | null;
  symbols: string[];
  previous_symbols: string[];
  entered_since_last_view: string[];
  exited_since_last_view: string[];
  notes: Record<string, string>;
  next_event: {
    id: string;
    title: string;
    currency: string;
    impact: string;
    event_time: string | null;
  } | null;
  last_viewed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export async function createSelection(body: {
  name?: string;
  parent_id?: string | null;
  asset_class?: string;
  sector?: string;
  country?: string;
  query?: string;
  symbols?: string[];
  min_chg_pct?: number | null;
  max_chg_pct?: number | null;
}): Promise<SelectionSnapshot> {
  return apiRequest<SelectionSnapshot>("/selections", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function listSelections(limit = 30): Promise<{ items: SavedSelectionSummary[] }> {
  return apiRequest<{ items: SavedSelectionSummary[] }>(`/selections?limit=${limit}`);
}

export async function getSelectionMembers(selectionId: string): Promise<SelectionSnapshot> {
  return apiRequest<SelectionSnapshot>(`/selections/${encodeURIComponent(selectionId)}/members`);
}

export async function getSelectionMap(selectionId: string): Promise<SelectionMapResponse> {
  return apiRequest<SelectionMapResponse>(`/maps/${encodeURIComponent(selectionId)}`);
}

export async function getSelectionBreadth(selectionId: string): Promise<SelectionBreadthResponse> {
  return apiRequest<SelectionBreadthResponse>(`/breadth/${encodeURIComponent(selectionId)}`);
}

export async function listWatchlists(): Promise<{ items: UserWatchlistItem[] }> {
  return apiRequest<{ items: UserWatchlistItem[] }>("/watchlists");
}

export async function createWatchlist(body: {
  name: string;
  workspace_kind: "watchlist" | "theme_basket" | "workspace";
  description?: string;
  symbols: string[];
  notes?: Record<string, string>;
  selection_id?: string | null;
}): Promise<UserWatchlistItem> {
  return apiRequest<UserWatchlistItem>("/watchlists", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateWatchlist(
  id: string,
  body: {
    name?: string;
    workspace_kind?: "watchlist" | "theme_basket" | "workspace";
    description?: string;
    symbols?: string[];
    notes?: Record<string, string>;
  },
): Promise<UserWatchlistItem> {
  return apiRequest<UserWatchlistItem>(`/watchlists/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export async function markWatchlistViewed(id: string): Promise<UserWatchlistItem> {
  return apiRequest<UserWatchlistItem>(`/watchlists/${encodeURIComponent(id)}/mark-viewed`, {
    method: "POST",
  });
}

export async function deleteWatchlist(id: string): Promise<{ deleted: boolean; id: string }> {
  return apiRequest<{ deleted: boolean; id: string }>(`/watchlists/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// ---------------------------------------------------------------------------
// Block 2: CBAR AZN Attribution & ETF Exposure Map
// ---------------------------------------------------------------------------

export interface PortfolioAznAttributionResponse {
  period: string;
  env_mode: string;
  cbar_rate_date: string;
  cbar_source: string;
  cbar_source_url: string;
  usd_azn_rate: number;
  usd_azn_start_rate: number;
  totals: {
    equity_usd: number;
    equity_azn: number;
    start_equity_usd: number;
    start_equity_azn: number;
    pnl_usd: number;
    pnl_azn: number;
  };
  attribution: {
    formula: string;
    r_local_pct: number;
    r_fx_pct: number;
    interaction_pct: number;
    r_azn_pct: number;
    market_contribution_azn: number;
    fx_contribution_azn: number;
    interaction_contribution_azn: number;
  };
  accounts: Array<{
    id: string;
    name: string;
    source_type: string;
    raw_currency: string;
    usc_converted: boolean;
    conversion_chain: string;
    equity_usd: number;
    equity_azn: number;
    r_local_pct: number;
    r_fx_pct: number;
    r_azn_pct: number;
  }>;
}

export interface PortfolioExposureBranch {
  channel: "DIRECT" | "ETF";
  fund_ticker: string | null;
  fund_name: string;
  fund_weight_in_portfolio_pct: number;
  issuer_weight_in_fund_pct: number;
  contribution_pct: number;
  as_of: string;
}

export interface PortfolioExposureIssuer {
  issuer: string;
  name: string;
  sector: string;
  country: string;
  direct_weight_pct: number;
  indirect_weight_pct: number;
  effective_weight_pct: number;
  effective_value_usd: number;
  branches: PortfolioExposureBranch[];
}

export interface PortfolioExposureMapResponse {
  formula: string;
  env_mode: string;
  total_value_usd: number;
  positions_count: number;
  etf_count: number;
  issuers_count: number;
  disclosed_weight_pct: number;
  undisclosed_weight_pct: number;
  undisclosed_funds: Array<{
    fund_ticker: string;
    fund_name: string;
    fund_weight_pct: number;
    disclosed_in_fund_pct: number;
    undisclosed_in_fund_pct: number;
    undisclosed_portfolio_pct: number;
    as_of: string;
    source: string;
  }>;
  issuers: PortfolioExposureIssuer[];
}

export async function getPortfolioAznAttribution(
  period = "30d",
  envMode = "live",
): Promise<PortfolioAznAttributionResponse> {
  return apiRequest<PortfolioAznAttributionResponse>(
    `/research/portfolio/azn-attribution?period=${encodeURIComponent(period)}&env_mode=${encodeURIComponent(envMode)}`,
  );
}

export async function getPortfolioExposureMap(envMode = "live"): Promise<PortfolioExposureMapResponse> {
  return apiRequest<PortfolioExposureMapResponse>(
    `/research/portfolio/exposure-map?env_mode=${encodeURIComponent(envMode)}`,
  );
}

// ---------------------------------------------------------------------------
// Block 3: SOFAZ Gold & Stablecoin USD Liquidity
// ---------------------------------------------------------------------------

export interface SofazGoldSnapshotItem {
  id: string;
  quarter_key: string;
  report_date: string;
  published_date: string;
  gold_tonnes: number;
  gold_share_pct: number;
  qoq_tonnes: number | null;
  qoq_share_pp: number | null;
  total_assets_usd_bn: number | null;
  gold_value_usd_bn: number | null;
  source_pdf_url: string;
  notes: string;
  is_verified: boolean;
  created_by: string;
}

export interface SofazGoldReportResponse {
  source: string;
  official_archive_url: string;
  latest: SofazGoldSnapshotItem | null;
  summary: {
    quarters_count: number;
    latest_tonnes: number;
    latest_share_pct: number;
    latest_qoq_tonnes: number | null;
    latest_qoq_share_pp: number | null;
    total_added_tonnes_window: number;
  };
  snapshots: SofazGoldSnapshotItem[];
}

export async function getSofazGoldReport(): Promise<SofazGoldReportResponse> {
  return apiRequest<SofazGoldReportResponse>("/research/sofaz/gold");
}

export async function upsertSofazSnapshot(body: {
  quarter_key: string;
  report_date: string;
  published_date?: string;
  gold_tonnes: number;
  gold_share_pct: number;
  total_assets_usd_bn?: number | null;
  gold_value_usd_bn?: number | null;
  source_pdf_url?: string;
  notes?: string;
  is_verified?: boolean;
}): Promise<SofazGoldReportResponse> {
  return apiRequest<SofazGoldReportResponse>("/research/sofaz/gold", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export interface StablecoinVenueMetrics {
  venue: string;
  pair: string;
  levels_count: number;
  snapshot_age_ms: number;
  error: string | null;
  vwap: number | null;
  peg_dev_bps: number | null;
  filled_usd: number;
  available_depth_usd: number;
  fill_ratio_pct: number;
  status: "full" | "partial" | "unavailable";
  levels_consumed: number;
  best_price: number | null;
  worst_price: number | null;
}

export interface StablecoinLiquidityResponse {
  coin: "USDT" | "USDC";
  quote_currency: "USD";
  side: "sell" | "buy";
  amount_usd: number;
  as_of_utc: string;
  formula: string;
  rate_policy: string;
  combined: {
    vwap: number | null;
    peg_dev_bps: number | null;
    filled_usd: number;
    available_depth_usd: number;
    fill_ratio_pct: number;
    status: "full" | "partial" | "unavailable";
    levels_consumed: number;
    best_price: number | null;
    worst_price: number | null;
  };
  venues: StablecoinVenueMetrics[];
  size_curve: Array<{
    amount_usd: number;
    vwap: number | null;
    peg_dev_bps: number | null;
    fill_ratio_pct: number;
    status: "full" | "partial" | "unavailable";
  }>;
}

export async function getStablecoinLiquidity(
  coin: "USDT" | "USDC",
  side: "sell" | "buy",
  amountUsd: number,
): Promise<StablecoinLiquidityResponse> {
  return apiRequest<StablecoinLiquidityResponse>(
    `/research/stablecoin-liquidity?coin=${encodeURIComponent(coin)}&side=${encodeURIComponent(side)}&amount_usd=${encodeURIComponent(String(amountUsd))}`,
  );
}

// ---------------------------------------------------------------------------
// Block 4: SEC EDGAR Structured Issuer Events & Portfolio SEC Alerts
// ---------------------------------------------------------------------------

export interface SecIssuerEventsResponse {
  symbol: string;
  cik: string | null;
  company_name: string;
  portfolio_weight_pct: number;
  direct_weight_pct: number;
  indirect_weight_pct: number;
  as_of_utc: string;
  sec_rate_budget: {
    limit_req_per_sec: number;
    enforced_req_per_sec: number;
    requests_made_session?: number;
    user_agent: string;
  };
  error: string | null;
  form4_cluster: {
    window_trading_days: number;
    unique_buyers: number;
    discretionary_buyers?: number;
    total_amount_usd: number;
    is_cluster: boolean;
    filings_scanned?: number;
    transactions: Array<{
      owner_name: string;
      role: string;
      transaction_date: string;
      filing_date: string;
      code: string;
      shares: number;
      price_usd: number;
      amount_usd: number;
      is_10b5_1: boolean;
      filing_url: string;
    }>;
  };
  debt_wall: {
    as_of: string | null;
    cash_and_st_investments_usd: number | null;
    total_scheduled_debt_usd: number;
    near_term_2y_debt_usd?: number;
    cash_to_2y_debt_ratio?: number | null;
    ladder: Array<{
      bucket: string;
      amount_usd: number;
      as_of: string | null;
    }>;
  };
  buybacks_dilution: {
    as_of: string | null;
    repurchased_usd: number | null;
    repurchased_shares: number | null;
    remaining_auth_usd: number | null;
    diluted_shares_latest: number | null;
    diluted_shares_yoy_pct: number | null;
    history: Array<{
      end: string;
      form: string;
      diluted_shares: number;
    }>;
  };
  material_8k: Array<{
    form: string;
    filing_date: string;
    accession_number: string;
    items: string[];
    descriptions: string[];
    severity: "critical" | "high";
    portfolio_weight_pct: number;
    filing_url: string;
  }>;
}

export interface PortfolioSecAlertsResponse {
  scanned_issuers: string[];
  alerts_count: number;
  alerts: Array<{
    kind: "8-K" | "FORM4_CLUSTER";
    symbol: string;
    company_name: string;
    portfolio_weight_pct: number;
    severity: "critical" | "high" | "info";
    title: string;
    date: string;
    filing_url: string;
  }>;
}

export async function getSecIssuerEvents(symbol: string, envMode = "live"): Promise<SecIssuerEventsResponse> {
  return apiRequest<SecIssuerEventsResponse>(
    `/research/sec-events/${encodeURIComponent(symbol.trim().toUpperCase())}?env_mode=${encodeURIComponent(envMode)}`,
  );
}

export async function getPortfolioSecAlerts(envMode = "live"): Promise<PortfolioSecAlertsResponse> {
  return apiRequest<PortfolioSecAlertsResponse>(
    `/research/sec-events/portfolio/alerts?env_mode=${encodeURIComponent(envMode)}`,
  );
}
