/**
 * Product priors — declarative constraints attached to each product, consumed
 * as inputs by the universal scraper framework.
 *
 * Architecture intent (per 2026-05-21 design): the scraper itself stays
 * product-agnostic. Per-product behavior (which panels are available, when
 * Meta first started serving data, attribution-specific cutoffs, etc.) is
 * declared HERE and threaded into the orchestrator at scrape time. Adding a
 * new product = add one file under src/products/byId/, not modify the
 * scraper.
 *
 * Stored in TS files (not DB) for git-tracked auditability + zero-deploy
 * iteration. If priors ever need runtime mutation (frontend editor, ops
 * tooling) we'll migrate to DB.
 */

export type ProductType = 'paid' | 'free_iap' | 'free_referral';

/**
 * Meta's funnel last-touch attribution was first served on this date.
 * Earlier snapshots either return a 30-day fallback (pre-2025-11-11) or
 * asymmetric per-product partial data through the 2025-11 transitional
 * window. Operator policy 2026-05-12: never store last-touch rows before
 * this floor.
 */
export const LAST_TOUCH_GLOBAL_AVAILABLE_FROM = '2025-12-01';

export interface PanelProfile {
  /**
   * Earliest snapshot_date (YYYY-MM-DD, Sunday-aligned) at which Meta serves
   * non-fallback data for this product × panel. Undefined → no floor known
   * yet; scraper will attempt but may fast-fail with no_data overlay.
   */
  firstSnapshot?: string;

  /**
   * Panel is permanently unavailable for this product (e.g., revenue/addon
   * on a free_referral product, or addon on a paid product with no DLC).
   * Scraper skips entirely — never attempts to open the panel page.
   */
  unavailable?: boolean;
}

/**
 * Revenue panel component-level constraints (operator 2026-05-26).
 * Per-day cutoffs WITHIN the revenue panel that distinguish when each
 * income-stream first generated data. The revenue panel page may have been
 * "available" earlier (firstSnapshot above), but the app_sales rows or
 * addon-content rows in revenue_total_revenue.csv only start populating from
 * these dates. Used by frontend rendering (skip pre-start gaps from "missing
 * data" alarms) and by scraper strategy (no point backfilling addon for
 * weeks before addonFirstDate).
 *
 * `null` (vs undefined) means "permanently absent for this product"
 * (e.g., HN never has addon). Undefined means "unknown floor".
 */
export interface RevenuePanelProfile extends PanelProfile {
  appSalesFirstDate?: string | null;  // YYYY-MM-DD daily floor
  addonFirstDate?:    string | null;
}

export interface FunnelAttributionProfile {
  /**
   * Per-attribution earliest snapshot. If undefined and the parent funnel
   * PanelProfile has firstSnapshot, that one applies. Useful when one
   * attribution started earlier than the other (e.g., event-surface always
   * existed; last-touch only from LAST_TOUCH_GLOBAL_AVAILABLE_FROM onward).
   */
  firstSnapshot?: string;

  /** Reserved for future use: attribution is permanently empty for this product. */
  permanentlyEmpty?: boolean;
}

export interface FunnelPanelProfile extends PanelProfile {
  attributions?: {
    'last-touch surface'?: FunnelAttributionProfile;
    'event surface'?: FunnelAttributionProfile;
  };
}

export interface ProductProfile {
  id: string;
  name: string;
  type: ProductType;
  panels: {
    overview: PanelProfile;
    revenue: RevenuePanelProfile;
    addon: PanelProfile;
    engagement: PanelProfile;
    funnel: FunnelPanelProfile;
  };
  behavior?: {
    /** Skip add-on content panel scrape entirely (paid product with no DLC). */
    skipAddonContent?: boolean;
  };
}

/**
 * Resolve the effective firstSnapshot for a (panel, attribution) tuple.
 * Returns the most-specific declared floor: attribution-level if set,
 * else panel-level if set, else undefined (no floor).
 */
export function resolveFirstSnapshot(
  profile: ProductProfile,
  panel: keyof ProductProfile['panels'],
  attribution?: 'last-touch surface' | 'event surface',
): string | undefined {
  const panelProfile = profile.panels[panel];
  if (panel === 'funnel' && attribution) {
    const attrProfile = (panelProfile as FunnelPanelProfile).attributions?.[attribution];
    if (attrProfile?.firstSnapshot) return attrProfile.firstSnapshot;
  }
  return panelProfile.firstSnapshot;
}

/**
 * Convenience: does this product's panel apply at all? (i.e., not declared
 * unavailable.) Combined with `resolveFirstSnapshot` covers eligibility.
 */
export function isPanelApplicable(
  profile: ProductProfile,
  panel: keyof ProductProfile['panels'],
): boolean {
  return !profile.panels[panel].unavailable;
}
