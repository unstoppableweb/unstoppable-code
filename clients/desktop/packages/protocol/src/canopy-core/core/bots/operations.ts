import { z } from 'zod';
import {
  RemoteBotModeReadRequestSchema,
  RemoteBotModeSchema,
} from '../../../remote-control/bot-mode-read';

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
  BotApprovalRemoveRuleParamsSchema,
  BotApprovalRemoveRuleResultSchema,
  BotApprovalResolveParamsSchema,
  BotApprovalResolveResultSchema,
} from './approvals';
import {
  BotSignInListParamsSchema,
  BotSignInListResultSchema,
  BotSignInRecordParamsSchema,
  BotSignInRecordResultSchema,
  BotSignInResolveParamsSchema,
  BotSignInResolveResultSchema,
} from './sign-ins';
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
  BotHomePrepareParamsSchema,
  BotHomePrepareResultSchema,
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
  BotCheckInsGetParamsSchema,
  BotCheckInsGetResultSchema,
  BotTriggersGetParamsSchema,
  BotTriggersGetResultSchema,
  BotBrowserProfileGetParamsSchema,
  BotBrowserProfileGetResultSchema,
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
import {
  BotDecisionsAnswerParamsSchema,
  BotDecisionsAnswerResultSchema,
  BotDecisionsApplyParamsSchema,
  BotDecisionsApplyResultSchema,
  BotDecisionsListParamsSchema,
  BotDecisionsListResultSchema,
  BotDecisionsReadArtifactParamsSchema,
  BotDecisionsReadArtifactResultSchema,
} from './decisions';

export const BOT_GRANTS = {
  read: 'core.bots.read',
  write: 'core.bots.write',
  placementWrite: 'core.bots.placement.write',
  archiveWrite: 'core.bots.archive.write',
  monitorsWrite: 'core.bots.monitors.write',
  sharedUpdatesRead: 'core.bots.sharedUpdates.read',
  sharedUpdatesWrite: 'core.bots.sharedUpdates.write',
  shareWrite: 'core.bots.share.write',
  workWrite: 'core.bots.work.write',
  decisionsRead: 'core.bots.decisions.read',
  decisionsWrite: 'core.bots.decisions.write',
  decisionsAnswer: 'core.bots.decisions.answer',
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
    'turns_running',
    'tasks_incomplete',
  ]),
  steps: z.array(BotArchiveStepSchema).optional(),
});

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

export const BOT_ARCHIVE_SHARE_REFUSALS = {
  sharing_not_stopped:
    'Sharing couldn’t be stopped, so the Bot wasn’t archived. Make sure the computer is online and logged in, then try again.',
  share_unconfirmed:
    'Couldn’t confirm whether this Bot is still shared, so it wasn’t archived. Nothing changed.',
} as const;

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
    'unknown_browser_profile',
    'browser_profile_agent_access_off',
    'browser_profile_not_created',
    'browser_profiles_unavailable',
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
  'core.bots.mode.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: RemoteBotModeReadRequestSchema,
    result: RemoteBotModeSchema,
    error: BotSettingsQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.settings.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 11,
    placement: 'core-only',
    params: BotSettingsGetParamsSchema,
    result: BotSettingsGetResultSchema,
    error: BotSettingsQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.checkIns.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotCheckInsGetParamsSchema,
    result: BotCheckInsGetResultSchema,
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
  'core.bots.browserProfile.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotBrowserProfileGetParamsSchema,
    result: BotBrowserProfileGetResultSchema,
    error: BotSettingsQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
  'core.bots.proposals.get': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 7,
    placement: 'core-only',
    params: BotProposalGetParamsSchema,
    result: BotProposalGetResultSchema,
    error: BotProposalQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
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

export const CORE_BOTS_PROPOSALS_SCHEMA_REVISION = 5;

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
      version: 14,
      placement: 'core-only',
      params: BotSettingsSaveParamsSchema,
      result: BotSettingsSaveResultSchema,
      error: BotSettingsInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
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
      version: 7,
      placement: 'core-only',
      params: BotProposalAnswerParamsSchema,
      result: BotProposalAnswerResultSchema,
      error: BotProposalInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  },
);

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

export const BOT_HOME_INSTRUCTION_DEFINITIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.bots.home.prepare': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotHomePrepareParamsSchema,
      result: BotHomePrepareResultSchema,
      error: BotInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  },
);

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
      version: 2,
      placement: 'core-only',
      params: BotApprovalAnswerParamsSchema,
      result: BotApprovalAnswerResultSchema,
      error: BotApprovalInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.approvals.removeRule': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 2,
      placement: 'core-only',
      params: BotApprovalRemoveRuleParamsSchema,
      result: BotApprovalRemoveRuleResultSchema,
      error: BotApprovalInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  });

const BotSignInErrorDetailsSchema = z.strictObject({
  reason: z.enum(['experiment_off', 'unknown_bot', 'storage_failed']),
  outcomeUnknown: z.boolean().optional(),
});
const botSignInErrorCodes = z.enum([
  'core.bots.unavailable',
  'core.bots.notFound',
  'core.bots.storageFailed',
]);

export const BotSignInQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botSignInErrorCodes.optional(),
  details: BotSignInErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotSignInInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botSignInErrorCodes.optional(),
  details: BotSignInErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const BOT_SIGN_IN_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.bots.signIns.list': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    version: 1,
    placement: 'core-only',
    params: BotSignInListParamsSchema,
    result: BotSignInListResultSchema,
    error: BotSignInQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [BOT_GRANTS.read],
  }),
});

export const BOT_SIGN_IN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.bots.signIns.record': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSignInRecordParamsSchema,
      result: BotSignInRecordResultSchema,
      error: BotSignInInstructionErrorSchema,
      idempotency: 'none',
      requiredGrants: [BOT_GRANTS.write],
    }),
    'core.bots.signIns.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotSignInResolveParamsSchema,
      result: BotSignInResolveResultSchema,
      error: BotSignInInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.write],
    }),
  });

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
      version: 2,
      placement: 'core-only',
      params: BotWorkApplyParamsSchema,
      result: BotWorkApplyResultSchema,
      error: BotWorkInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.workWrite],
    }),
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

const BotDecisionsErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    'experiment_off',
    'unknown_bot',
    'storage_failed',
    'decision_not_found',
    'revision_conflict',
    'not_open',
    'open_limit',
    'invalid_change',
    'invalid_answer',
  ]),
  outcomeUnknown: z.boolean().optional(),
  currentRevision: z.int().min(1).optional(),
});
const botDecisionsErrorCodes = z.enum([
  'core.bots.unavailable',
  'core.bots.notFound',
  'core.bots.storageFailed',
  'core.bots.revisionConflict',
  'core.bots.invalidInput',
  'core.bots.decisionRefused',
]);

export const BotDecisionsQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: botDecisionsErrorCodes.optional(),
  details: BotDecisionsErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const BotDecisionsInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: botDecisionsErrorCodes.optional(),
    details: BotDecisionsErrorDetailsSchema.optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const BOT_DECISIONS_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.bots.decisions.list': defineCanopyQuery({
      plane: 'core',
      domain: 'bots',
      version: 2,
      placement: 'core-only',
      params: BotDecisionsListParamsSchema,
      result: BotDecisionsListResultSchema,
      error: BotDecisionsQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.decisionsRead],
    }),
    'core.bots.decisions.readArtifact': defineCanopyQuery({
      plane: 'core',
      domain: 'bots',
      version: 1,
      placement: 'core-only',
      params: BotDecisionsReadArtifactParamsSchema,
      result: BotDecisionsReadArtifactResultSchema,
      error: BotDecisionsQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [BOT_GRANTS.decisionsRead],
    }),
  },
);

export const BOT_DECISIONS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.bots.decisions.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 2,
      placement: 'core-only',
      params: BotDecisionsApplyParamsSchema,
      result: BotDecisionsApplyResultSchema,
      error: BotDecisionsInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.decisionsWrite],
    }),
    'core.bots.decisions.answer': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      version: 2,
      placement: 'core-only',
      params: BotDecisionsAnswerParamsSchema,
      result: BotDecisionsAnswerResultSchema,
      error: BotDecisionsInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [BOT_GRANTS.decisionsAnswer],
    }),
  });

export const BOT_STREAM_DEFINITIONS = defineCanopyStreamRegistry('core', {
  'core.bots.events': defineCanopyStream({
    plane: 'core',
    domain: 'bots',
    version: 2,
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
