import {
  createRecommendedConnectorsHintSeen,
  type RecommendedConnectorsHintSeen,
} from '@canopy/ui-app/capability';

let seen: RecommendedConnectorsHintSeen | null = null;

/**
 * The renderer's one record of which recommended tools each project's
 * composer hint already showed (CAN-8460 phase 05b), in origin-local storage.
 */
export function recommendedConnectorsHintSeen(): RecommendedConnectorsHintSeen {
  // The shared store keeps its record in memory when a read or write fails.
  seen ??= createRecommendedConnectorsHintSeen(window.localStorage);
  return seen;
}
