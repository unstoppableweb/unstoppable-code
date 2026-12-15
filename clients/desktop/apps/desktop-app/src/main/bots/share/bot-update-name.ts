/**
 * The name line of Review update (CAN-9529 S7c), pure.
 *
 * Says what Update would do with the copy's name, read in the order U9
 * (`writeIdentity`, `bot-update-apply.ts`) decides it: the copy takes the
 * creator's name only while it has a name a share gave it, and then only
 * when no other Bot has it. Update decides again at its write, so a rename
 * after Review still wins.
 */
import type { SharedBotDocument } from '@canopy/protocol/bots';
import { botNameKey } from '@canopy/protocol/ui-labels';
import type { BotSharedUpdateDiff } from '@canopy/protocol/canopy-core';
import type { BotInstalledFrom } from '../bot-settings';
import { renamedByCreator, touchedNames } from './bot-update-apply';

/** Undefined when Update has nothing to do or say about the name. */
export function reviewedName(
  installed: BotInstalledFrom,
  local: { readonly name: string; readonly otherBotNames: readonly string[] },
  latest: SharedBotDocument,
): BotSharedUpdateDiff['name'] {
  const renamed = renamedByCreator(installed, latest);
  const given = new Set(
    touchedNames(installed, latest, installed.pendingUpdate),
  );
  if (renamed) given.add(installed.installedName);
  const named = local.name === latest.name;
  const takesName = !named && given.has(local.name);
  if (!renamed && !takesName) return undefined;
  const line = { before: local.name, after: latest.name };
  if (named) return { ...line, result: 'replaced' };
  if (!takesName) return { ...line, result: 'kept' };
  // As the registry compares names (botNameKey).
  const wanted = botNameKey(latest.name);
  const taken = local.otherBotNames.some((name) => botNameKey(name) === wanted);
  return { ...line, result: taken ? 'in_use' : 'replaced' };
}
