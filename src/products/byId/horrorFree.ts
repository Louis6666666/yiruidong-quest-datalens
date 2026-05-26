import type { ProductProfile } from '../types';

export const horrorFree: ProductProfile = {
  id: '7804019456313851',
  name: 'Horror Free',
  type: 'free_referral',
  panels: {
    overview:   { firstSnapshot: '2024-11-10' },
    revenue:    { unavailable: true },
    addon:      { unavailable: true },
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
