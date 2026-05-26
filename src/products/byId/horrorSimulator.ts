import type { ProductProfile } from '../types';

export const horrorSimulator: ProductProfile = {
  id: '6847023095354894',
  name: 'Horror Simulator',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-10' },
    revenue:    { firstSnapshot: '2024-11-10' },
    addon:      { firstSnapshot: '2024-11-10' },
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
