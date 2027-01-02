import type {
  SharedBotDocument,
  SharedBotRoutine,
} from '@canopy/protocol/bots';
import type { BotSharedUpdateDiff } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import type {
  AutomationAction,
  AutomationCreateRequest,
  AutomationTrigger,
} from '@canopy/desktop-shared/types';
import {
  computeSharedBotUpdateDiff as computeUpdateDiff,
  sharedRoutineAsWritten as asWritten,
  type LocalBotCopy as CoreLocalBotCopy,
  type ProjectedRoutineFields as RoutineFields,
} from '@canopy/core-runtime/node/bots';
import type { BotInstalledFrom } from '../bot-settings';

export { routineProjectionHash } from '@canopy/core-runtime/node/bots/share/routine-install';

export type ProjectedRoutineFields = RoutineFields<
  AutomationTrigger,
  AutomationAction
>;

export function sharedRoutineAsWritten(
  botId: BotId,
  routine: SharedBotRoutine,
): {
  readonly request: AutomationCreateRequest;
  readonly fields: ProjectedRoutineFields;
} {
  return asWritten(botId, routine, localPromptModelFields);
}

export type LocalBotCopy = CoreLocalBotCopy<ProjectedRoutineFields>;

export function computeSharedBotUpdateDiff(
  botId: BotId,
  installed: BotInstalledFrom,
  local: LocalBotCopy,
  latest: SharedBotDocument,
): Omit<BotSharedUpdateDiff, 'name'> {
  return computeUpdateDiff(
    botId,
    installed,
    local,
    latest,
    localPromptModelFields,
  );
}
