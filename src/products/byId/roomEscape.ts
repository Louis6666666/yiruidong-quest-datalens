import type { ProductProfile } from '../types';

export const roomEscape: ProductProfile = {
  id: '8790343097672718',
  name: 'Room Escape',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-17' },
    // RE: app_sales from 2024-09-09; no addon ever. Per operator 2026-05-26.
    // DB currently has app_sales from 2024-11-11 (~9 weeks missing).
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
