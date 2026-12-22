import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  BotToolCheckParamsSchema,
  BotToolCheckResultSchema,
  BotApprovalAnswerParamsSchema,
  BotApprovalAnswerResultSchema,
  BotApprovalClaimParamsSchema,
  BotApprovalClaimResultSchema,
  BotApprovalListParamsSchema,
  BotApprovalListResultSchema,
  BotApprovalResolveParamsSchema,
  BotApprovalResolveResultSchema,
} from './approvals';
import {
  BotArchiveParamsSchema,
  BotArchiveProgressParamsSchema,
  BotArchiveProgressResultSchema,
  BotArchiveResultSchema,
  BotArchiveStepSchema,
  BotCreateParamsSchema,
  BotDeleteParamsSchema,
  BotEventsItemSchema,
  BotEventsOpenResultSchema,
  BotEventsParamsSchema,
  BotGetParamsSchema,
  BotLegacyMigrationGetParamsSchema,
  BotLegacyMigrationGetResultSchema,
  BotLegacyMigrationListParamsSchema,
  BotLegacyMigrationListResultSchema,
  BotLegacyMigrationRunParamsSchema,
  BotLegacyMigrationRunResultSchema,
  BotListParamsSchema,
  BotListResultSchema,
  BotMonitorNotifyParamsSchema,
  BotMonitorNotifyResultSchema,
  BotMonitorStartParamsSchema,
  BotMonitorStartResultSchema,
  BotMonitorStopParamsSchema,
  BotMonitorStopResultSchema,
  BotMonitorsListParamsSchema,
  BotMonitorsListResultSchema,
  BotHeldTasksListParamsSchema,
  BotHeldTasksListResultSchema,
  BotPlacementPinsSetParamsSchema,
  BotPlacementUpdateParamsSchema,
  BotPrimarySetParamsSchema,
  BotProposalAnswerParamsSchema,
  BotProposalAnswerResultSchema,
  BotProposalCreateParamsSchema,
  BotProposalCreateResultSchema,
  BotProposalGetParamsSchema,
  BotProposalGetResultSchema,
  BotResultSchema,
  BotSetPinsParamsSchema,
  BotSettingsGetParamsSchema,
  BotSettingsGetResultSchema,
  BotTriggersGetParamsSchema,
  BotTriggersGetResultSchema,
  BotSettingsSaveParamsSchema,
  BotSettingsSaveResultSchema,
  BotSetupPinsParamsSchema,
  BotSetupPinsResultSchema,
  BotSharedUpdateApplyParamsSchema,
  BotSharedUpdateApplyResultSchema,
  BotSharedUpdateDismissParamsSchema,
  BotSharedUpdateDismissResultSchema,
  BotSharedUpdateReviewParamsSchema,
  BotSharedUpdateReviewResultSchema,
  BotSharedUpdatesCheckParamsSchema,
  BotSharedUpdatesCheckResultSchema,
  BotShareDeletionParamsSchema,
  BotShareDeletionResultSchema,
  BotShareImportParamsSchema,
  BotShareImportResultSchema,
  BotShareInspectImportParamsSchema,
  BotShareInspectImportResultSchema,
  BotSharePublishParamsSchema,
  BotSharePublishResultSchema,
  BotShareStateParamsSchema,
  BotShareStateResultSchema,
  BotShareStopParamsSchema,
  BotShareStopResultSchema,
  BotUnarchiveParamsSchema,
  BotUpdateParamsSchema,
} from './schemas';
import {
  BotSuggestionClaimParamsSchema,
  BotSuggestionClaimResultSchema,
  BotWorkApplyParamsSchema,
  BotWorkApplyResultSchema,
  BotWorkListParamsSchema,
  BotWorkListResultSchema,
} from './work';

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
  /**
   * Reading whether a shared Bot's copy has a newer version, and what it
   * would change, through `core.bots.sharedUpdates.check` and `.review`
   * (CAN-9529): the person's own Bots list and Bot page. It changes nothing.
   */
  sharedUpdatesRead: 'core.bots.sharedUpdates.read',
  /**
   * Not now on a copy's update, through `core.bots.sharedUpdates.dismiss`,
   * which hides that version only, and Update, through `.apply`, which
   * writes the version Review showed to the copy (CAN-9529).
   */
  sharedUpdatesWrite: 'core.bots.sharedUpdates.write',
  /**
   * The person's Share, Publish update and Stop sharing of a custom Bot,
   * through `core.bots.share.*` (CAN-9525 on core-daemon, CAN-9910), and
   * a delete's share steps (CAN-9594). Only the desktop's own app window
   * asks: every share channel is blocked for Remote Control, agents and
   * the CLI.
   */
  shareWrite: 'core.bots.share.write',
  /**
   * A Bot's work record, through `core.bots.work.apply`, and its unprompted
   * suggestions, through `core.bots.suggestions.claim`. Only the desktop
   * owner holds it; it sets who made each change (the Bot or the person).
   */
  workWrite: 'core.bots.work.write',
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

/**
 * CAN-9988: why an archive that stops sharing was refused, in fixed words
 * for this computer and Remote Control alike: never the stop's own message,
 * which can carry a cloud error.
 */
export const BOT_ARCHIVE_SHARE_REFUSALS = {
  sharing_not_stopped:
    'Sharing couldn’t be stopped, so the Bot wasn’t archived. Make sure the computer is online and logged in, then try again.',
  share_unconfirmed:
    'Couldn’t confirm whether this Bot is still shared, so it wasn’t archived. Nothing changed.',
} as const;

/**
 * `core.bots.delete` (CAN-9594) and `core.bots.archive` (CAN-9988).
 * `sharing_not_stopped`: the Bot's share couldn't be stopped.
 * `share_unconfirmed`: it couldn't be read or confirmed gone, or another
 * account made it. Either way the Bot is not deleted or archived.
 */
const BotShareStopErrorSchema = BotInstructionErrorSchema.extend({
  code: z
    .enum([
      ...botErrorCodes.options,
      'core.bots.sharingNotStopped',
      'core.bots.shareUnconfirmed',
    ])
    .optional(),
  details: BotOperationErrorDetailsSchema.extend({
    reason: z.enum([
      ...BotOperationErrorDetailsSchema.shape.reason.options,
      'sharing_not_stopped',
      'share_unconfirmed',
    ]),
  }).optional(),
});

const BotSettingsErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    ...BotOperationErrorDetailsSchema.shape.reason.options,
    'unsupported_instruction_layout',
    'unsupported_definition_version',
  ]),
  steps: z.array(BotArchiveStepSchema).optional(),
});

const botSettingsErrorCodes = z.enum([
  ...botErrorCodes.options,
  'core.bots.unsupportedInstructionLayout',
  'core.bots.unsupportedDefinitionVersion',
]);

export const BotSettingsQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botSettingsErrorCodes.optional(),
  details: BotSettingsErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotSettingsInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: botSettingsErrorCodes.optional(),
    details: BotSettingsErrorDetailsSchema.optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const BotMonitorStartErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    'experiment_off',
    'limit_reached',
    'no_primary',
    'storage_failed',
    'unknown_bot',
  ]),
});

const botMonitorStartErrorCodes = z.enum([
  'core.bots.unavailable',
  'core.bots.monitorLimitReached',
  'core.bots.monitorNoPrimary',
  'core.bots.storageFailed',
  'core.bots.notFound',
]);

export const BotMonitorStartErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botMonitorStartErrorCodes.optional(),
  details: BotMonitorStartErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const BotProposalOperationErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    'experiment_off',
    'not_found',
    'accepted',
    'declined',
    'expired',
    'accept_in_progress',
    'quota_exceeded',
    'idempotency_conflict',
    'chat_state_unavailable',
    'unknown_bot',
    'name_conflict',
    'invalid_input',
    'unknown_project',
    'default_bot_protected',
    'revision_conflict',
    'instructions_changed',
    'instructions_too_long',
    'unknown_routine',
    'not_own_routine',
    'routine_changed',
    'wake_check_secret',
    'wake_check_invisible',
    'wake_check_blank',
    'wake_check_too_long',
    'wake_check_unchanged',
    'admission_revoked',
    'turn_stopped',
    'storage_failed',
  ]),
  currentRevision: z.number().int().nonnegative().optional(),
  errorCode: z.string().max(64).optional(),
  errorMessage: z.string().max(512).optional(),
});

const botProposalErrorCodes = z.enum([
  'core.bots.unavailable',
  'core.bots.notFound',
  'core.bots.revisionConflict',
  'core.bots.nameConflict',
  'core.bots.invalidInput',
  'core.bots.unknownProject',
  'core.bots.defaultBotProtected',
  'core.bots.storageFailed',
  'core.bots.proposalRefused',
  'core.bots.proposalQuotaExceeded',
  'core.bots.proposalIdempotencyConflict',
  'core.bots.admissionRevoked',
]);

export const BotProposalQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botProposalErrorCodes.optional(),
  details: BotProposalOperationErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotProposalInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: botProposalErrorCodes.optional(),
    details: BotProposalOperationErrorDetailsSchema.optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const BotEventsEndSchema = CanopyStreamEndSchema.extend({
  error: BotQueryErrorSchema.nullable(),
});

/** Owner-only. This read is never installed in the in-process dispatcher. */
export const BOT_SETUP_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.bots.setup.pins': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotSetupPinsParamsSchema,
    result: BotSetupPinsResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
});

export const BOT_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.bots.list': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 2,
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
    version: 2,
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
  // CAN-10290 S3: the Bot tasks held for a free slot. Desktop main only.
  'core.bots.heldTasks.list': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotHeldTasksListParamsSchema,
    result: BotHeldTasksListResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  // CAN-9529: reads the share, so an answer can change between calls.
  'core.bots.sharedUpdates.check': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotSharedUpdatesCheckParamsSchema,
    result: BotSharedUpdatesCheckResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.sharedUpdatesRead],
  }),
  'core.bots.sharedUpdates.review': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 3,
    placement: 'core-only',
    params: BotSharedUpdateReviewParamsSchema,
    result: BotSharedUpdateReviewResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.sharedUpdatesRead],
  }),
  'core.bots.settings.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    // 11: the check-in settings (checkIns, activeHours, suggestionsPerDay).
    version: 11,
    placement: 'core-only',
    params: BotSettingsGetParamsSchema,
    result: BotSettingsGetResultSchema,
    error: BotSettingsQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.triggers.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotTriggersGetParamsSchema,
    result: BotTriggersGetResultSchema,
    error: BotSettingsQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.proposals.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 6,
    placement: 'core-only',
    params: BotProposalGetParamsSchema,
    result: BotProposalGetResultSchema,
    error: BotProposalQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  // CAN-9910: the install modal's read of a shared Bot, core-daemon only.
  'core.bots.share.inspectImport': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotShareInspectImportParamsSchema,
    result: BotShareInspectImportResultSchema,
    error: BotQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.shareWrite],
  }),
});

/**
 * Daemon-only Bot legacy Orchestrator task migration queries (CAN-9910 B3a).
 * Kept outside `BOT_QUERY_DEFINITIONS` so Electron main's in-process
 * `DESKTOP_QUERY_DEFINITIONS` never registers them.
 */
export const BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.bots.legacyMigration.get': defineCanopyQuery({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotLegacyMigrationGetParamsSchema,
      result: BotLegacyMigrationGetResultSchema,
      error: BotQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.read],
    }),
    'core.bots.legacyMigration.list': defineCanopyQuery({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotLegacyMigrationListParamsSchema,
      result: BotLegacyMigrationListResultSchema,
      error: BotQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.read],
    }),
  },
);

/**
 * CAN-9953: what a daemon advertises for `core.bots.proposals.*`. An app
 * uses another build's daemon for them only at this revision: an older one
 * still applies a Bot's "Don't ask again" choices without a card.
 */
export const CORE_BOTS_PROPOSALS_SCHEMA_REVISION = 5;

/**
 * CAN-10681: a daemon that advertises this for `core.bots.create` stores
 * `ownerScope`. Main sends it to no other build's daemon.
 */
export const CORE_BOTS_OWNER_SCOPE_SCHEMA_REVISION = 1;

export const BOT_INSTRUCTION_DEFINITIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.bots.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 2,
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
      version: 2,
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
      version: 2,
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
      version: 2,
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
      version: 2,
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
      version: 3,
      placement: 'core-only',
      params: BotDeleteParamsSchema,
      result: BotResultSchema,
      error: BotShareStopErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.write],
    }),
    // BOTS-56: both converge on their end state, so a retry is harmless.
    'core.bots.archive': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 3,
      placement: 'core-only',
      params: BotArchiveParamsSchema,
      result: BotArchiveResultSchema,
      error: BotShareStopErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.archiveWrite],
    }),
    'core.bots.unarchive': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 2,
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
    // CAN-9529: dismissing a version again changes nothing.
    'core.bots.sharedUpdates.dismiss': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSharedUpdateDismissParamsSchema,
      result: BotSharedUpdateDismissResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.sharedUpdatesWrite],
    }),
    'core.bots.settings.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      // 12: the checkIns, activeHours and suggestionsPerDay kinds.
      version: 12,
      placement: 'core-only',
      params: BotSettingsSaveParamsSchema,
      result: BotSettingsSaveResultSchema,
      error: BotSettingsInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
    // CAN-9529 S7b: applying a version again replays to the same copy.
    'core.bots.sharedUpdates.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSharedUpdateApplyParamsSchema,
      result: BotSharedUpdateApplyResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.sharedUpdatesWrite],
    }),
    // CAN-9910: the Share dialog's read. Its only write is rule Q″'s fence
    // of an earlier create, which a repeat finds already fenced.
    'core.bots.share.state': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotShareStateParamsSchema,
      result: BotShareStateResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.shareWrite],
    }),
    // CAN-9910: every write is tied to the reviewed state (rules N and V),
    // so a repeat of a request that landed is `changed_elsewhere` and sends
    // nothing; a create is keyed in the cloud (rule Q).
    'core.bots.share.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSharePublishParamsSchema,
      result: BotSharePublishResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.shareWrite],
    }),
    // CAN-9910: a repeat of a Stop that landed finds no record.
    'core.bots.share.stop': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotShareStopParamsSchema,
      result: BotShareStopResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.shareWrite],
    }),
    // CAN-9594 on core-daemon: an acceptance counts once and a stop that
    // landed finds no record, so a repeat changes nothing more.
    'core.bots.share.deletion': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotShareDeletionParamsSchema,
      result: BotShareDeletionResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.shareWrite],
    }),
    // CAN-9910: adding a copy of a shared Bot (CAN-9527), core-daemon only.
    // Replays answer from the saved import receipt (Rule R) and unfinished
    // imports resume from the daemon's pending-import store (Rule P/S).
    'core.bots.share.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotShareImportParamsSchema,
      result: BotShareImportResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.shareWrite],
    }),
    'core.bots.monitors.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotMonitorStartParamsSchema,
      result: BotMonitorStartResultSchema,
      error: BotMonitorStartErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.monitors.notify': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotMonitorNotifyParamsSchema,
      result: BotMonitorNotifyResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.proposals.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 2,
      placement: 'core-only',
      params: BotProposalCreateParamsSchema,
      result: BotProposalCreateResultSchema,
      error: BotProposalInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.proposals.answer': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 6,
      placement: 'core-only',
      params: BotProposalAnswerParamsSchema,
      result: BotProposalAnswerResultSchema,
      error: BotProposalInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  },
);

/**
 * Served by `core-daemon` only, to its proven desktop owner (CAN-9910): the
 * daemon is the Bot registry's one writer, so Electron main names a Bot's
 * Primary chat through it. Not part of the public catalog: no interface,
 * window or web core reaches it.
 */
export const BOT_PRIMARY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.bots.primary.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotPrimarySetParamsSchema,
      result: BotResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'none',
      requiredGrants: [BOT_GRANTS.write],
    }),
  });

/**
 * Daemon-only Bot legacy Orchestrator task migration instruction (CAN-9910 B3a).
 * Kept outside `BOT_INSTRUCTION_DEFINITIONS` so Electron main's in-process
 * `DESKTOP_INSTRUCTION_DEFINITIONS` never registers it.
 */
export const BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.bots.legacyMigration.run': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotLegacyMigrationRunParamsSchema,
      result: BotLegacyMigrationRunResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  });

/**
 * CAN-10157 (Bot modes S6b): why a `core.bots.approvals.*` call failed.
 * `outcomeUnknown`: a write whose rename may have landed.
 */
const BotApprovalErrorDetailsSchema = z.strictObject({
  reason: z.enum(['experiment_off', 'storage_failed']),
  outcomeUnknown: z.boolean().optional(),
});
const botApprovalErrorCodes = z.enum([
  'core.bots.unavailable',
  'core.bots.storageFailed',
]);

export const BotApprovalQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botApprovalErrorCodes.optional(),
  details: BotApprovalErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotApprovalInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: botApprovalErrorCodes.optional(),
    details: BotApprovalErrorDetailsSchema.optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

/**
 * CAN-10157 (Bot modes S6b): the Bot-mode approvals store, served by
 * `core-daemon` to its proven desktop owner. Kept outside
 * `BOT_QUERY_DEFINITIONS` and `BOT_INSTRUCTION_DEFINITIONS` so Electron
 * main's in-process dispatcher never registers them; main's own fallback
 * calls the same store under the same file lock.
 */
export const BOT_APPROVAL_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.bots.approvals.list': defineCanopyQuery({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotApprovalListParamsSchema,
      result: BotApprovalListResultSchema,
      error: BotApprovalQueryErrorSchema,
      idempotency: 'inherent',
      // Owner only: rows carry the stored call (D0 R10).
      requiredGrants: [BOT_GRANTS.write],
    }),
  },
);

export const BOT_APPROVAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.bots.approvals.checkTool': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotToolCheckParamsSchema,
      result: BotToolCheckResultSchema,
      error: BotApprovalInstructionErrorSchema,
      idempotency: 'none',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.approvals.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotApprovalResolveParamsSchema,
      result: BotApprovalResolveResultSchema,
      error: BotApprovalInstructionErrorSchema,
      idempotency: 'none',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.approvals.claim': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotApprovalClaimParamsSchema,
      result: BotApprovalClaimResultSchema,
      error: BotApprovalInstructionErrorSchema,
      idempotency: 'none',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.approvals.answer': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      // 2 (CAN-10157 S6d): Always allow and the not_eligible result.
      version: 2,
      placement: 'core-only',
      params: BotApprovalAnswerParamsSchema,
      result: BotApprovalAnswerResultSchema,
      error: BotApprovalInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  });

/**
 * Why a `core.bots.work.*` call failed. `outcomeUnknown`: a write whose
 * rename may have landed.
 */
const BotWorkErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    'experiment_off',
    'unknown_bot',
    'storage_failed',
    'item_not_found',
    'revision_conflict',
    'item_limit',
    'invalid_change',
    'not_allowed',
    'text_secret',
  ]),
  outcomeUnknown: z.boolean().optional(),
});
const botWorkErrorCodes = z.enum([
  'core.bots.unavailable',
  'core.bots.notFound',
  'core.bots.storageFailed',
  'core.bots.revisionConflict',
  'core.bots.invalidInput',
  'core.bots.workRefused',
]);

export const BotWorkQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botWorkErrorCodes.optional(),
  details: BotWorkErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotWorkInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botWorkErrorCodes.optional(),
  details: BotWorkErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

/**
 * A Bot's work record, served by `core-daemon` alone, the record's only
 * writer. Kept outside `BOT_QUERY_DEFINITIONS` and
 * `BOT_INSTRUCTION_DEFINITIONS` so Electron main's in-process dispatcher
 * never registers them: a daemon failure is a typed failure, never a write
 * from main.
 */
export const BOT_WORK_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.bots.work.list': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotWorkListParamsSchema,
    result: BotWorkListResultSchema,
    error: BotWorkQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
});

export const BOT_WORK_INSTRUCTION_DEFINITIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.bots.work.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotWorkApplyParamsSchema,
      result: BotWorkApplyResultSchema,
      error: BotWorkInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.workWrite],
    }),
    // Whether one unprompted suggestion may be sent now; a grant is recorded.
    'core.bots.suggestions.claim': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSuggestionClaimParamsSchema,
      result: BotSuggestionClaimResultSchema,
      error: BotWorkInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.workWrite],
    }),
  },
);

export const BOT_STREAM_DEFINITIONS = defineCanopyStreamRegistry('core', {
  'core.bots.events': defineCanopyStream({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
    params: BotEventsParamsSchema,
    openResult: BotEventsOpenResultSchema,
    item: BotEventsItemSchema,
    end: BotEventsEndSchema,
    error: BotQueryErrorSchema,
  }),
});
