import type { ProductProfile } from '../types';

export const boxingFitness: ProductProfile = {
  id: '5570284493072465',
  name: 'BOXING FITNESS',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-17' },
    // BF: app_sales from 2024-09-09; no addon ever (paid w/o DLC). Per operator
    // 2026-05-26. DB currently has app_sales from 2024-11-11 (~9 weeks missing).
    revenue: {
      firstSnapshot: '2024-09-15',
      appSalesFirstDate: '2024-09-09',
      addonFirstDate:    null,
    },
    addon:      { unavailable: true },  // paid with no DLC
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
    skipAddonContent: true,  // matches products.scraper_flags
  },
};
