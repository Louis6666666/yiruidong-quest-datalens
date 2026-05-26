import type { ProductProfile } from '../types';

/** See animalBattlegrounds.ts header for free_iap launch context. */
export const lethalAnimal: ProductProfile = {
  id: '23963943953294730',
  name: 'Lethal Animal',
  type: 'free_iap',
  panels: {
    overview:   { firstSnapshot: '2025-12-21' },
    revenue:    { firstSnapshot: '2025-12-21' },
    addon:      { firstSnapshot: '2025-12-21' },
    engagement: { firstSnapshot: '2025-12-21' },
    funnel: {
      firstSnapshot: '2025-12-21',
      attributions: {
        'event surface':      { firstSnapshot: '2025-12-21' },
        'last-touch surface': { firstSnapshot: '2025-12-21' },
      },
    },
  },
};
