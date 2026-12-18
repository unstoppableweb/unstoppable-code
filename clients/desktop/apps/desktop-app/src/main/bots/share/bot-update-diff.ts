/**
 * What an update of a shared Bot's copy would change (CAN-9529), pure.
 * CAN-9910 BS-5 and BS-9 moved the projection, baseline, and diff computation
 * to `@canopy/core-runtime/node/bots`; this binds main's `localPromptModelFields`
 * and keeps main's exported shapes for its callers.
 */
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

export { routineProjectionHash } from './bot-routines-install';
/**
 * The owner tag `computeSharedBotUpdateDiff` compares workflow routines
 * against. Keeping this re-export also keeps `bot-workflow-routine-install.ts`
 * (and through it `automations/review-hold.ts`) in the Update leaf's main
 * modules, which the bot-share golden lists exactly.
 */
export { SHARED_WORKFLOW_OWNER } from './bot-workflow-routine-install';

/**
 * A routine as requested or as stored: the fields an update overwrites.
 * CAN-9910 BS-5: the projection (rule R5) and the copy baseline are in
 * `@canopy/core-runtime/node/bots` (`share/routine-install.ts`).
 */
export type ProjectedRoutineFields = RoutineFields<
  AutomationTrigger,
  AutomationAction
>;

/** A shared routine as this computer writes it: the request and its fields. */
export function sharedRoutineAsWritten(
  botId: BotId,
  routine: SharedBotRoutine,
): {
  readonly request: AutomationCreateRequest;
  readonly fields: ProjectedRoutineFields;
} {
  return asWritten(botId, routine, localPromptModelFields);
}

/** A shared Bot's copy as it is on this computer now. */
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
