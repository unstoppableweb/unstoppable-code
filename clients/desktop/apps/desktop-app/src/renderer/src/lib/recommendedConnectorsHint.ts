import {
  createRecommendedConnectorsHintSeen,
  type RecommendedConnectorsHintSeen,
} from '@canopy/ui-app/capability';

let seen: RecommendedConnectorsHintSeen | null = null;

export function recommendedConnectorsHintSeen(): RecommendedConnectorsHintSeen {
  seen ??= createRecommendedConnectorsHintSeen(window.localStorage);
  return seen;
}
