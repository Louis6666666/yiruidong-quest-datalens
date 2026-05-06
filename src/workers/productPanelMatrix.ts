import type { PanelName, ProductType } from '../types/panels';

/**
 * Single source of truth for which panels apply to which product type.
 *
 * Boundaries (do not mix):
 *   paid          → all 5 panels (full revenue + addon)
 *   free_iap      → all 5 panels (revenue without app sales/refunds/copies)
 *   free_referral → NO revenue, NO addon_content (referral products have no IAP)
 */
export const PANEL_MATRIX: Record<ProductType, readonly PanelName[]> = {
  paid: ['overview', 'funnel', 'revenue', 'engagement', 'addon_content'],
  free_iap: ['overview', 'funnel', 'revenue', 'engagement', 'addon_content'],
  free_referral: ['overview', 'funnel', 'engagement'],
};

export function isPanelAllowed(productType: ProductType, panel: PanelName): boolean {
  return PANEL_MATRIX[productType]?.includes(panel) ?? false;
}

/** Return only panels valid for the given product type, preserving caller order. */
export function filterApplicablePanels(productType: ProductType, panels: readonly PanelName[]): PanelName[] {
  const allowed = PANEL_MATRIX[productType] ?? [];
  return panels.filter(p => allowed.includes(p));
}

/** Inverse: panels the caller asked for that are NOT allowed for this product type. */
export function disallowedPanels(productType: ProductType, panels: readonly PanelName[]): PanelName[] {
  const allowed = PANEL_MATRIX[productType] ?? [];
  return panels.filter(p => !allowed.includes(p));
}
