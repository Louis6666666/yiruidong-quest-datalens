import type { ProductProfile } from '../types';

export const roomEscape: ProductProfile = {
  id: '8790343097672718',
  name: 'Room Escape',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-17' },
    revenue:    { firstSnapshot: '2024-11-17' },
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
