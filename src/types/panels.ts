// ========== Shared JSON sub-types ==========

export interface TimeSeriesPoint {
  date: string;
  value: number;
}

/** KPI value scraped from chart section DOM */
export interface PanelKpi {
  label: string;
  value: string;
  numeric?: number;
}

// ========== Product ==========

export type ProductType = 'free_iap' | 'paid' | 'free_referral';

export interface ScraperFlags {
  skip_addon_content?: boolean;
}

export interface Product {
  id: string; // Meta App ID
  name: string;
  platform: string;
  product_type: ProductType;
  status?: string;
  build_version?: string;
  category?: string;
  organization?: string;
  scraper_flags?: ScraperFlags | null;
  created_at: string;
  updated_at: string;
}

// ========== Collection Run ==========

export type RunStatus = 'running' | 'success' | 'failed' | 'partial';

export interface CollectionRun {
  id: string;
  product_id: string;
  status: RunStatus;
  started_at: string;
  completed_at?: string;
  error?: string;
  panels?: string; // JSON array of panel names collected
  created_at: string;
}

// ========== Panel 1: Overview ==========

export interface PanelOverview {
  id: number;
  product_id: string;
  snapshot_date: string;
  period_days: number;
  lifetime_addon_revenue?: number;
  lifetime_installs?: number;
  lifetime_active_users?: number;
  period_addon_revenue?: number;
  period_installs?: number;
  period_active_users?: number;
  avg_time_spent_minutes?: number;
  rating_avg?: number;
  rating_count?: number;
  rating_5?: number;
  rating_4?: number;
  rating_3?: number;
  rating_2?: number;
  rating_1?: number;
  rating_5_count?: number;
  rating_4_count?: number;
  rating_3_count?: number;
  rating_2_count?: number;
  rating_1_count?: number;
  top_countries?: { country: string; pct: number }[];
  ts_addon_revenue?: TimeSeriesPoint[];
  ts_installs?: TimeSeriesPoint[];
  ts_active_users?: TimeSeriesPoint[];
  ts_avg_time?: TimeSeriesPoint[];
  // Paid product fields
  lifetime_copies_sold?: number;
  lifetime_app_sales_revenue?: number;
  ts_copies_sold?: TimeSeriesPoint[];
  ts_app_sales_revenue?: TimeSeriesPoint[];
  run_id?: string;
  created_at: string;
}

export interface PanelOverviewInput
  extends Omit<PanelOverview, 'id' | 'created_at'> {}

// ========== Panel 2: Funnel ==========

export interface FunnelSurfaceTotal {
  surface: string;
  reach: number;
  clicks: number;
  conversions: number;
  wishlist?: number;
}

export interface FunnelSurfaceRate {
  surface: string;
  reach_to_click: number;
  click_to_conversion: number;
}

export interface FunnelTimeSeries {
  date: string;
  reach: number;
  clicks: number;
  conversions: number;
  wishlist_adds?: number;
}

export interface ConversionTimeSeries {
  date: string;
  click_to_wishlist_rate?: number;
  click_to_conversion_rate?: number;
}

export interface WishlistTimeSeries {
  date: string;
  active: number;
  additions: number;
  purchases: number;
  deletions: number;
}

export interface PanelFunnel {
  id: number;
  product_id: string;
  snapshot_date: string;
  period_days: number;
  attribution?: string;
  delay_days?: number;
  reach?: number;
  clicks?: number;
  conversions?: number;
  wishlist_adds?: number;
  reach_to_click_rate?: number;
  click_to_conversion_rate?: number;
  reach_to_conversion_rate?: number;
  active_wishlists?: number;
  wishlist_additions?: number;
  wishlist_purchases?: number;
  wishlist_deletions?: number;
  surface_totals?: FunnelSurfaceTotal[];
  surface_rates?: FunnelSurfaceRate[];
  ts_funnel?: FunnelTimeSeries[];
  ts_conversion?: ConversionTimeSeries[];
  ts_wishlist_90d?: TimeSeriesPoint[];
  ts_wishlist?: WishlistTimeSeries[];
  run_id?: string;
  created_at: string;
}

export interface PanelFunnelInput
  extends Omit<PanelFunnel, 'id' | 'created_at'> {}

// ========== Panel 3: Revenue ==========

export interface RevenueTimeSeries {
  date: string;
  type: 'purchases' | 'refunds';
  revenue: number;
}

export interface EntitlementGrantTimeSeries {
  date: string;
  grant_reason: string;
  count: number;
}

export interface AddonRevenueTimeSeries {
  date: string;
  revenue: number;
  entitlements: number;
}

export interface AddonItem {
  item: string;
  revenue: number;
  entitlements: number;
  first_time?: number;
}

export interface RefundByReason {
  reason: string;
  revenue: number;
}

export interface PanelRevenue {
  id: number;
  product_id: string;
  snapshot_date: string;
  period_days: number;
  // ── Unambiguous scalars (2026-05-22 spec) ──────────────────────────────
  gross_revenue?: number;       // = app_sales + addon_revenue (未扣退款)
  net_revenue?: number;         // = gross_revenue - total_refunds (Meta KPI 口径)
  app_sales_revenue?: number;   // 本体销售收入 gross (paid only)
  addon_revenue?: number;       // 内购销售收入 gross
  app_refunds?: number;         // 本体退款 USD (paid only)
  addon_refunds?: number;       // 内购退款 USD
  total_refunds?: number;       // = app_refunds + addon_refunds
  app_entitlements?: number;    // 本体授权合计 = copies_sold + key_entitlements (paid only)
  copies_sold?: number;         // 本体售卖数 (paid only)
  key_entitlements?: number;    // key 授权 (reason != 'Copies sold')
  addon_entitlements?: number;  // 内购授权数
  // ── Deprecated mirrors (kept for backward compat; same values as above) ──
  /** @deprecated use `gross_revenue` */
  total_revenue?: number;
  /** @deprecated use `addon_entitlements` */
  total_entitlements?: number;
  // ── Time series ──
  ts_total_revenue?: RevenueTimeSeries[];
  ts_entitlement_grants?: EntitlementGrantTimeSeries[];
  ts_addon_revenue?: AddonRevenueTimeSeries[];
  ts_addon_entitlements?: TimeSeriesPoint[];
  addon_items?: AddonItem[];
  ts_refunds?: TimeSeriesPoint[];
  ts_app_sales_revenue?: TimeSeriesPoint[];
  ts_copies_sold?: TimeSeriesPoint[];
  ts_refunds_by_reason?: RefundByReason[];
  kpis?: PanelKpi[];
  run_id?: string;
  created_at: string;
}

export interface PanelRevenueInput
  extends Omit<PanelRevenue, 'id' | 'created_at'> {}

// ========== Panel 4: Add-on Content ==========

export interface FirstTimeVsRecurring {
  date: string;
  recurring: number;
  first_time: number;
}

export interface EntitlementSource {
  source: string;
  revenue: number;
  entitlements: number;
}

export interface PanelAddonContent {
  id: number;
  product_id: string;
  snapshot_date: string;
  period_days: number;
  total_revenue?: number;
  total_entitlements?: number;
  first_time_entitlements?: number;
  total_bundles?: number;
  ts_entitlements?: TimeSeriesPoint[];
  ts_bundles?: TimeSeriesPoint[];
  ts_first_time_vs_recurring?: FirstTimeVsRecurring[];
  arpu?: number;
  arppu?: number;
  ts_arpu?: TimeSeriesPoint[];
  ts_arppu?: TimeSeriesPoint[];
  entitlement_sources?: EntitlementSource[];
  addon_items?: AddonItem[];
  kpis?: PanelKpi[];
  run_id?: string;
  created_at: string;
}

export interface PanelAddonContentInput
  extends Omit<PanelAddonContent, 'id' | 'created_at'> {}

// ========== Panel 5: User Engagement ==========

export interface GrowthTimeSeries {
  date: string;
  new_users: number;
  retained_7d?: number;
  retained_30d?: number;
  resurrected_7d?: number;
  resurrected_30d?: number;
}

export interface TimeSpentTimeSeries {
  date: string;
  per_user_min: number;
  per_session_min: number;
}

export interface RetentionCohort {
  cohort_date: string;
  new_users: number;
  windows: RetentionWindow[];
}

export interface RetentionWindow {
  window: number; // D1, D3, D7, D14, D28
  retention_pct: number; // decimal
}

export interface RetentionData {
  cohort_size: number;
  window_size: number;
  cohorts: RetentionCohort[];
}

export interface PanelEngagement {
  id: number;
  product_id: string;
  snapshot_date: string;
  period_days: number;
  active_users?: number;
  new_users?: number;
  retained_7d?: number;
  retained_30d?: number;
  resurrected_7d?: number;
  resurrected_30d?: number;
  avg_time_per_user_minutes?: number;
  avg_time_per_session_minutes?: number;
  ts_active_users?: TimeSeriesPoint[];
  ts_growth?: GrowthTimeSeries[];
  ts_time_spent?: TimeSpentTimeSeries[];
  retention_weekly_7d?: RetentionData;
  retention_weekly_30d?: RetentionData;
  retention_monthly_7d?: RetentionData;
  retention_monthly_30d?: RetentionData;
  kpis?: PanelKpi[];
  run_id?: string;
  created_at: string;
}

export interface PanelEngagementInput
  extends Omit<PanelEngagement, 'id' | 'created_at'> {}

// ========== API Response Wrappers ==========

export interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
  total?: number;
}

export type PanelName =
  | 'overview'
  | 'funnel'
  | 'revenue'
  | 'addon_content'
  | 'engagement';

export const ALL_PANELS: PanelName[] = [
  'overview',
  'funnel',
  'revenue',
  'addon_content',
  'engagement',
];
