import type { ProductProfile } from '../types';

export const boxingFitness: ProductProfile = {
  id: '5570284493072465',
  name: 'BOXING FITNESS',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-17' },
    revenue:    { firstSnapshot: '2024-11-17' },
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
