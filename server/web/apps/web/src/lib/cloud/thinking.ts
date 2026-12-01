import type { CoreThinkingLevel } from '@canopy/protocol/thinking';

// The guard lives with the shared cloud model catalog projection, which
// filters a model's declared levels with it on desktop and web (CAN-6753).
export {
  isCoreThinkingLevel,
  type CoreThinkingLevel,
} from '@canopy/protocol/thinking';

/**
 * A thinking level update for Core. `null` is the separate reset operation
 * and omission means preserve, so neither is a capability value.
 */
export type CoreThinkingUpdate = CoreThinkingLevel | null;
