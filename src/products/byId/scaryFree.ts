import type { ProductProfile } from '../types';

export const scaryFree: ProductProfile = {
  id: '6904307006303740',
  name: 'Scary Free',
  type: 'free_referral',
  panels: {
    overview:   { firstSnapshot: '2024-12-01' },  // overview started later
    revenue:    { unavailable: true },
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
};
