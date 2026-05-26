import type { ProductProfile } from '../types';

export const dungeonFree: ProductProfile = {
  id: '7766928490091147',
  name: 'Dungeon Free',
  type: 'free_referral',
  panels: {
    overview:   { firstSnapshot: '2024-11-10' },
    revenue:    { unavailable: true },  // free_referral has no revenue
    addon:      { unavailable: true },  // free_referral has no DLC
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
