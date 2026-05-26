import type { ProductProfile } from '../types';

export const pixelDungeon: ProductProfile = {
  id: '6743334779111805',
  name: 'Pixel Dungeon',
  type: 'paid',
  panels: {
    overview:   { firstSnapshot: '2024-11-10' },
    // PD revenue data goes back to the week of Sep 2 2024 (week-end 2024-09-08)
    // per operator confirmation 2026-05-22. Earlier weeks need backfill.
    revenue:    { firstSnapshot: '2024-09-08' },
    // PD didn't ship Add-on content until early March 2025; addon panel data
    // begins the week of Mar 3 2025 (week-end 2025-03-09).
    addon:      { firstSnapshot: '2025-03-09' },
    engagement: { firstSnapshot: '2024-11-10' },
    funnel: {
      firstSnapshot: '2024-11-10',
      attributions: {
        'event surface':      { firstSnapshot: '2024-11-10' },
        'last-touch surface': { firstSnapshot: '2025-12-01' },  // global floor
      },
    },
  },
};
