/**
 * The name line of Review update (CAN-9529 S7c), pure.
 * CAN-9910 BS-9 moved the logic to `@canopy/core-runtime/node/bots`; this
 * binds main's `renamedByCreator` and `touchedNames` until BS-10a moves them.
 */
import type { SharedBotDocument } from '@canopy/protocol/bots';
import type { BotSharedUpdateDiff } from '@canopy/protocol/canopy-core';
import { reviewedName as coreReviewedName } from '@canopy/core-runtime/node/bots';
import type { BotInstalledFrom } from '../bot-settings';
import { renamedByCreator, touchedNames } from './bot-update-apply';

/** Undefined when Update has nothing to do or say about the name. */
export function reviewedName(
  installed: BotInstalledFrom,
  local: { readonly name: string; readonly otherBotNames: readonly string[] },
  latest: SharedBotDocument,
): BotSharedUpdateDiff['name'] {
  return coreReviewedName(installed, local, latest, {
    renamedByCreator,
    touchedNames,
  });
}
