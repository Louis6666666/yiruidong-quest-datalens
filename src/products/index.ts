/**
 * Product profile registry. Lookup by Meta App ID.
 * Add a new product = create src/products/byId/{name}.ts and register here.
 */

import type { ProductProfile } from './types';
import { animalBattlegrounds } from './byId/animalBattlegrounds';
import { boxingFitness } from './byId/boxingFitness';
import { dungeonFree } from './byId/dungeonFree';
import { escapeFree } from './byId/escapeFree';
import { fitnessFree } from './byId/fitnessFree';
import { horrorFree } from './byId/horrorFree';
import { horrorNights } from './byId/horrorNights';
import { horrorSimulator } from './byId/horrorSimulator';
import { lethalAnimal } from './byId/lethalAnimal';
import { pixelDungeon } from './byId/pixelDungeon';
import { roomEscape } from './byId/roomEscape';
import { scaryFree } from './byId/scaryFree';

const ALL: ProductProfile[] = [
  animalBattlegrounds,
  boxingFitness,
  dungeonFree,
  escapeFree,
  fitnessFree,
  horrorFree,
  horrorNights,
  horrorSimulator,
  lethalAnimal,
  pixelDungeon,
  roomEscape,
  scaryFree,
];

const REGISTRY: Record<string, ProductProfile> = Object.fromEntries(ALL.map(p => [p.id, p]));

export function getProductProfile(id: string): ProductProfile | undefined {
  return REGISTRY[id];
}

export function listProductProfiles(): ProductProfile[] {
  return [...ALL];
}

export { ProductProfile } from './types';
export {
  LAST_TOUCH_GLOBAL_AVAILABLE_FROM,
  resolveFirstSnapshot,
  isPanelApplicable,
} from './types';
