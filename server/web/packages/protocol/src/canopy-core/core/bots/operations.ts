import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  BotArchiveParamsSchema,
  BotArchiveProgressParamsSchema,
  BotArchiveProgressResultSchema,
  BotArchiveResultSchema,
  BotArchiveStepSchema,
  BotCreateParamsSchema,
  BotDeleteParamsSchema,
  BotGetParamsSchema,
  BotListParamsSchema,
  BotListResultSchema,
  BotMonitorStopParamsSchema,
  BotMonitorStopResultSchema,
  BotMonitorsListParamsSchema,
  BotMonitorsListResultSchema,
  BotPlacementPinsSetParamsSchema,
  BotPlacementUpdateParamsSchema,
  BotResultSchema,
  BotSetPinsParamsSchema,
  BotUnarchiveParamsSchema,
  BotUpdateParamsSchema,
} from './schemas';

export const BOT_GRANTS = {
  read: 'core.bots.read',
  write: 'core.bots.write',
  /**
   * The person's sidebar placement of a Bot only: `pinnedToTop`,
   * `showInSidebar` and project pins, through the `core.bots.placement.*`
   * instructions. It never reaches a Bot's name, description, glyph,
   * creation or deletion (BOTS-08).
   */
  placementWrite: 'core.bots.placement.write',
  /**
   * Archiving and unarchiving a custom Bot only, through `core.bots.archive`
   * and `.unarchive` (BOTS-56): the person's own action in the Bots list.
   * It never reaches a Bot's identity, pins, creation or deletion.
   */
  archiveWrite: 'core.bots.archive.write',
  /**
   * Stopping a Bot's monitor of a task only, through
   * `core.bots.monitors.stop` (BOTS-21): the person's own Stop monitoring on
   * a row the Bot created. It never starts a monitor or reaches a Bot.
   */
  monitorsWrite: 'core.bots.monitors.write',
} as const;

export const BotOperationErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    'unknown_bot',
    'revision_conflict',
    'name_conflict',
    'invalid_input',
    'unknown_project',
    'default_bot_protected',
    'experiment_off',
    'storage_failed',
    'archive_incomplete',
    'archive_in_progress',
    /** BOTS-27: a delete refused while the Bot has a running chat. */
    'turns_running',
    /** BOTS-27: the Bot is archived, but not every Task reached the archive. */
    'tasks_incomplete',
  ]),
  /**
   * BOTS-56, `archive_incomplete` only: every step of the archive that was
   * refused, with the kind still running and why.
   */
  steps: z.array(BotArchiveStepSchema).optional(),
});

/** Why a Bot registry operation failed; the `details.reason` of its error. */
export type BotOperationErrorReason = z.output<
  typeof BotOperationErrorDetailsSchema
>['reason'];

const botErrorCodes = z.enum([
  'core.bots.notFound',
  'core.bots.revisionConflict',
  'core.bots.nameConflict',
  'core.bots.invalidInput',
  'core.bots.unknownProject',
  'core.bots.defaultBotProtected',
  'core.bots.unavailable',
  'core.bots.storageFailed',
  'core.bots.archiveIncomplete',
  'core.bots.archiveInProgress',
  'core.bots.turnsRunning',
  'core.bots.tasksIncomplete',
]);

export const BotQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botErrorCodes.optional(),
  details: BotOperationErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botErrorCodes.optional(),
  details: BotOperationErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const BOT_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.bots.list': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotListParamsSchema,
    result: BotListResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotGetParamsSchema,
    result: BotResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.archive.progress': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotArchiveProgressParamsSchema,
    result: BotArchiveProgressResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  // BOTS-21: every live Bot's monitors, for the creator mark and listings.
  'core.bots.monitors.list': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotMonitorsListParamsSchema,
    result: BotMonitorsListResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
});

export const BOT_INSTRUCTION_DEFINITIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.bots.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotCreateParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotUpdateParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.pins.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSetPinsParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.placement.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotPlacementUpdateParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.placementWrite],
    }),
    'core.bots.placement.pins.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotPlacementPinsSetParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.placementWrite],
    }),
    'core.bots.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotDeleteParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.write],
    }),
    // BOTS-56: both converge on their end state, so a retry is harmless.
    'core.bots.archive': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotArchiveParamsSchema,
      result: BotArchiveResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.archiveWrite],
    }),
    'core.bots.unarchive': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotUnarchiveParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.archiveWrite],
    }),
    // BOTS-21: stopping converges, so a retry is harmless.
    'core.bots.monitors.stop': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotMonitorStopParamsSchema,
      result: BotMonitorStopResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.monitorsWrite],
    }),
  },
);
