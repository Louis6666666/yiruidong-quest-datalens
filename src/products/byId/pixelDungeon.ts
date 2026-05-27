import type { ProductProfile } from '../types';

export const pixelDungeon: ProductProfile = {
  id: '6743334779111805',
  name: 'Pixel Dungeon',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-10' },
    // PD revenue: app_sales from 2024-09-09 (data-confirmed 2026-05-27 — same
    // launch cohort as BF/RE/HN/HS, all 5 paid products start the week of
    // 2024-09-15). Addon from 2025-02-27 (operator said 03-03 but data shows
    // 02-27 ✓).
    revenue: {
      firstSnapshot: '2024-09-15',
      appSalesFirstDate: '2024-09-09',
      addonFirstDate:    '2025-02-27',
    },
    // PD didn't ship Add-on content until early March 2025; addon panel data
    // begins the week of Mar 3 2025 (week-end 2025-03-09).
    addon:      { firstSnapshot: '2025-03-09' },
    engagement: { firstSnapshot: '2024-11-10' },
    funnel: {
      firstSnapshot: '2024-11-10',
      attributions: {
        'event surface':      { firstSnapshot: '2024-11-10' },
        'last-touch surface': { firstSnapshot: '2025-12-01' },  // global floor
      },
    },
  },
};
