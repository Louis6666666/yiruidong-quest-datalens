import type { ProductProfile } from '../types';

export const horrorNights: ProductProfile = {
  id: '8921525787889402',
  name: 'Horror Nights',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-17' },
    // HN: app_sales from 2024-09-09 (operator's original "2024-09-02" was off
    // by 1 week; confirmed 2026-05-27 — Meta returns fallback data for any
    // pre-09-09 query, and the 2024-09-15 week's CSVs first-row is 2024-09-09
    // matching BF/RE/Quest-launch cohort. No addon ever (no DLC).
    revenue: {
      firstSnapshot: '2024-09-15',
      appSalesFirstDate: '2024-09-09',
      addonFirstDate:    null,
    },
    addon:      { unavailable: true },
    engagement: { firstSnapshot: '2024-11-17' },
    funnel: {
      firstSnapshot: '2024-11-17',
      attributions: {
        'event surface':      { firstSnapshot: '2024-11-17' },
        'last-touch surface': { firstSnapshot: '2025-12-01' },
      },
    },
  },
  behavior: {
    skipAddonContent: true,
  },
};
