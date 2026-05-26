import type { ProductProfile } from '../types';

/**
 * Lethal Animal and Animal Battlegrounds (both free_iap) launched on Meta's
 * platform in late 2025. Memory `reference_quest_known_data_gaps`: pre-2025-12-21
 * weeks legitimately have no data.
 */
export const animalBattlegrounds: ProductProfile = {
  id: '9937659779651191',
  name: 'Animal Battlegrounds',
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
        'last-touch surface': { firstSnapshot: '2025-12-21' },  // global floor met
      },
    },
  },
};
