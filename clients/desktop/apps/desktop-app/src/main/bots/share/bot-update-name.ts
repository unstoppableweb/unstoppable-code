import type { SharedBotDocument } from '@canopy/protocol/bots';
import type { BotSharedUpdateDiff } from '@canopy/protocol/canopy-core';
import { reviewedName as coreReviewedName } from '@canopy/core-runtime/node/bots';
import type { BotInstalledFrom } from '../bot-settings';
import { renamedByCreator, touchedNames } from './bot-update-apply';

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
