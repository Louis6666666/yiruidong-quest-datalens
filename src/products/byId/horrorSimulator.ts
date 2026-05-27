import type { ProductProfile } from '../types';

export const horrorSimulator: ProductProfile = {
  id: '6847023095354894',
  name: 'Horror Simulator',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-10' },
    // HS: app_sales from 2024-09-09 (operator's original "2024-09-02" was off
    // by 1 week; confirmed 2026-05-27 — same launch cohort as BF/RE/HN, real
    // first data Sunday is 2024-09-15 with CSV first-row 2024-09-09). Addon
    // shipped 2025-03-31 (operator + data agree ✓).
    revenue: {
      firstSnapshot: '2024-09-15',
      appSalesFirstDate: '2024-09-09',
      addonFirstDate:    '2025-03-31',
    },
    addon:      { firstSnapshot: '2025-04-06' },  // week-end Sunday for addon panel data
    engagement: { firstSnapshot: '2024-11-10' },
    funnel: {
      firstSnapshot: '2024-11-10',
      attributions: {
        'event surface':      { firstSnapshot: '2024-11-10' },
        'last-touch surface': { firstSnapshot: '2025-12-01' },
      },
    },
  },
};
