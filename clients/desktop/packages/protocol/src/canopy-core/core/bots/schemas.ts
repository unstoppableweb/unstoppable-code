import { z } from 'zod';

import { MAX_ARCHIVE_RETENTION_DAYS } from '../../../archive-retention';
import { BotModeSchema } from '../../../bots/bot-mode';
import { BotTemplateProvenanceSchema } from '../../../bots/bot-templates';
import {
  BotTriggerChangeSchema,
  BotTriggerSettingsSchema,
} from '../../../bots/bot-triggers';
import {
  SHARED_BOT_MAX_BYTES,
  SHARED_BOT_MAX_ROUTINE_ID_LENGTH,
  SHARED_BOT_MAX_ROUTINES,
  type BotContentFinding,
  type SharedBotDocument,
  type SharedBotScreeningResult,
  type SharedBotSummary,
} from '../../../bots';
import { BOT_SHARE_FAILURE_REASONS } from '../../../bots/share-desktop';
import { canopyJsonObjectSchemaWithin } from '../../errors';
import { APP_ADVISOR_BOT_ID } from '../../../chat-targets';
import { CanopyRequestMetadataSchema } from '../../common';
import { CanopyStreamCursorSchema } from '../../definitions';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_PROPOSAL_PARTS,
  BotAgentGlyphSchema,
  BotDescriptionSchema,
  BotGlyphSchema,
  BotGlyphWriteSchema,
  BotIdSchema,
  BotNameSchema,
  BotOwnerScopeSchema,
  BotRecordSchema,
} from './record';
import {
  BotActiveHoursSchema,
  BotCheckInsSettingSchema,
  BotSuggestionsPerDaySchema,
} from './work';

export const BOT_PROJECT_ID_MAX_LENGTH = 512;
const projectId = z.string().min(1).max(BOT_PROJECT_ID_MAX_LENGTH);
const expectedRevision = z.number().int().nonnegative();

export const BOT_PLACEMENT_MAX_PINS = 256;
const projectIds = z.array(projectId).max(BOT_PLACEMENT_MAX_PINS);

export const BotKeyedRequestMetadataSchema =
  CanopyRequestMetadataSchema.required({ idempotencyKey: true });

export const BotListParamsSchema = z.strictObject({});

export const BotGetParamsSchema = z.strictObject({ botId: BotIdSchema });

export const BotSetupPinsParamsSchema = z.strictObject({ projectIds });
export const BotSetupPinsResultSchema = z.strictObject({ pins: projectIds });
export type BotSetupPinsParams = z.output<typeof BotSetupPinsParamsSchema>;
export type BotSetupPinsResult = z.output<typeof BotSetupPinsResultSchema>;

export const BotCreateParamsSchema = z.strictObject({
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  pins: projectIds.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  ownerScope: BotOwnerScopeSchema.optional(),
  _meta: BotKeyedRequestMetadataSchema,
});

const BotUpdatePatchBaseSchema = z.strictObject({
  name: BotNameSchema.optional(),
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  ownerScope: BotOwnerScopeSchema.optional(),
  unpin: projectIds.min(1).optional(),
});

export const BotUpdatePatchSchema = BotUpdatePatchBaseSchema.refine(
  (patch) => Object.values(patch).some((value) => value !== undefined),
  { message: 'A Bot patch names at least one field.' },
).meta({ minProperties: 1 });

export const BotUpdateParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedRevision,
  patch: BotUpdatePatchSchema,
  _meta: BotKeyedRequestMetadataSchema,
});

export const BotSetPinsParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedRevision,
  projectIds,
  _meta: BotKeyedRequestMetadataSchema,
});

export const BotPlacementPatchSchema = z
  .strictObject({
    showInSidebar: z.boolean().optional(),
    pinnedToTop: z.boolean().optional(),
  })
  .refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    { message: 'A Bot placement patch names at least one field.' },
  )
  .meta({ minProperties: 1 });

export const BotPlacementUpdateParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedRevision,
  patch: BotPlacementPatchSchema,
  _meta: BotKeyedRequestMetadataSchema,
});

export const BotPlacementPinsSetParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedRevision,
  projectIds,
  _meta: BotKeyedRequestMetadataSchema,
});

export const BotDeleteParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedRevision,
  _meta: BotKeyedRequestMetadataSchema,
});

export const BotHomePrepareParamsSchema = z.strictObject({
  botId: BotIdSchema,
});
export const BotHomePrepareResultSchema = z.strictObject({});

export const BotPrimarySetParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedPrimaryRevision: expectedRevision,
  primaryChatId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
});

export const BOT_ARCHIVE_ACTIVITY_KINDS = [
  'schedules',
  'workflow_runs',
  'queued_messages',
  'turns',
  'watchers',
] as const;

export const BotArchiveActivityKindSchema = z.enum(BOT_ARCHIVE_ACTIVITY_KINDS);

export const BotArchiveStepSchema = z.strictObject({
  kind: BotArchiveActivityKindSchema,
  status: z.enum(['pending', 'stopping', 'stopped', 'failed']),
  found: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  reason: z.string().min(1).max(500).nullable(),
});

export const BotArchiveParamsSchema = z.strictObject({
  botId: BotIdSchema,
  stopSharing: z.boolean().optional(),
});

export const BotUnarchiveParamsSchema = z.strictObject({ botId: BotIdSchema });

export const BotArchiveProgressParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotArchiveResultSchema = z.strictObject({
  bot: BotRecordSchema,
  steps: z.array(BotArchiveStepSchema),
});

export const BotArchiveProgressResultSchema = z.strictObject({
  steps: z.array(BotArchiveStepSchema).nullable(),
});

export const BotMonitorsListParamsSchema = z.strictObject({});

const monitorTaskId = z.string().min(1).max(512);

export const BotMonitorSchema = z.strictObject({
  botId: BotIdSchema,
  projectId: monitorTaskId,
  taskId: monitorTaskId,
  title: z.string().max(512).nullable(),
  startedBy: z.enum(['creation', 'bot']),
  startedAt: z.iso.datetime({ offset: true }),
});

export const BotMonitorsListResultSchema = z.strictObject({
  monitors: z.array(BotMonitorSchema),
});

export const BotMonitorStopParamsSchema = z.strictObject({
  botId: BotIdSchema,
  projectId: monitorTaskId,
  taskId: monitorTaskId,
});

export const BotMonitorStopResultSchema = z.strictObject({
  state: z.enum(['stopped', 'not_monitoring']),
});

export const BOT_MONITOR_TITLE_MAX = 512;

export const BOT_MONITOR_STARTED_BY = ['creation', 'bot'] as const;

export const BotMonitorStartParamsSchema = z.strictObject({
  botId: BotIdSchema,
  projectId: monitorTaskId,
  taskId: monitorTaskId,
  title: z.string().max(BOT_MONITOR_TITLE_MAX).nullable(),
  startedBy: z.enum(BOT_MONITOR_STARTED_BY),
});

export const BotMonitorStartResultSchema = z.strictObject({
  state: z.enum(['started', 'already_monitoring']),
});

const botChatId = z.string().min(1).max(256);
const botIsoTimestamp = z.iso.datetime({ offset: true });
const botHex64 = z.string().regex(/^[0-9a-f]{64}$/);

const botChatTerminalAddressSchema = z.union([
  z.strictObject({
    projectId: monitorTaskId,
    taskId: monitorTaskId,
    chatId: botChatId,
  }),
  z.strictObject({
    botId: BotIdSchema,
    taskId: monitorTaskId,
    chatId: botChatId,
  }),
]);

export const BotChatTerminalEventSchema = z.strictObject({
  eventId: z.string().min(1).max(512),
  address: botChatTerminalAddressSchema,
  sourceInputId: z.string().max(512),
  occurredAt: z.string().min(1).max(128),
  disposition: z.enum(['completed', 'interrupted', 'error', 'no_output']),
  endReason: z.enum(['unaccepted', 'abandoned']).optional(),
  resumesInputIds: z.array(z.string().min(1).max(512)).max(128).optional(),
});

export const BotMonitorNotifyParamsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chat_terminal'),
    event: BotChatTerminalEventSchema,
  }),
  z.strictObject({
    kind: z.literal('scope_ended'),
    scopeProjectId: monitorTaskId,
    worktreeId: monitorTaskId,
  }),
  z.strictObject({
    kind: z.literal('project_ended'),
    scopeProjectId: monitorTaskId,
  }),
  z.strictObject({
    kind: z.literal('bot_ended'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    kind: z.literal('flush_notices'),
  }),
]);

export const BotMonitorNotifyResultSchema = z.strictObject({
  accepted: z.literal(true),
});

export const BOT_PROPOSAL_REFUSAL_REASONS = [
  'name_conflict',
  'revision_conflict',
  'unknown_bot',
  'unknown_project',
  'default_bot_protected',
  'invalid_input',
  'chat_archived',
  'instructions_changed',
  'instructions_too_long',
  'unknown_routine',
  'not_own_routine',
  'routine_changed',
  'wake_check_secret',
  'wake_check_invisible',
  'wake_check_blank',
  'wake_check_too_long',
  'unknown_browser_profile',
  'browser_profile_agent_access_off',
  'browser_profile_not_created',
] as const;
export type BotProposalRefusalReason =
  (typeof BOT_PROPOSAL_REFUSAL_REASONS)[number];

export const BOT_PROPOSAL_MAX_NOTICES = 8;
const BOT_PROPOSAL_MAX_AUTO_APPLY = 500;
export const BOT_WAKE_CHECK_MAX_LENGTH = 20_000;

export const BotProposalIdSchema = z
  .string()
  .regex(
    /^bot_proposal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

export const BotProposalNoticeIdSchema = z
  .string()
  .regex(
    /^bot-proposal-notice-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

export const BotProposalRefusalReasonSchema = z.enum(
  BOT_PROPOSAL_REFUSAL_REASONS,
);

export const BotProposerSchema = z.strictObject({
  kind: z.enum(['project_agent', 'app_advisor']),
  projectId: monitorTaskId,
  worktreeId: monitorTaskId,
  chatId: botChatId,
});

const uniqueStrings = (values: string[]): boolean =>
  new Set(values).size === values.length;

const proposalProjectIdsSchema = z
  .array(projectId)
  .max(BOT_PLACEMENT_MAX_PINS)
  .refine(uniqueStrings, 'Project IDs must be unique');

const proposalInstructionsTextSchema = z
  .string()
  .max(BOT_INSTRUCTIONS_MAX_LENGTH)
  .refine((value) => value.trim().length > 0, 'Text must not be blank.');

export const BotInstructionsEditSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('append'),
    text: proposalInstructionsTextSchema,
  }),
  z.strictObject({
    op: z.literal('replace'),
    find: proposalInstructionsTextSchema,
    replaceWith: proposalInstructionsTextSchema,
  }),
  z.strictObject({
    op: z.literal('remove'),
    find: proposalInstructionsTextSchema,
  }),
]);

const proposalDescriptionSchema = z
  .string()
  .trim()
  .max(BOT_DESCRIPTION_MAX_LENGTH)
  .refine((value) => !/[\r\n]/.test(value), {
    message: 'A Bot description is one line.',
  });

export const BOT_PROPOSAL_BRIEF_MAX_LENGTH = 20_000;

export const BOT_PROPOSAL_BRIEF_STATES = [
  'pending',
  'sent',
  'not_delivered',
  'unknown',
] as const;
export type BotProposalBriefState = (typeof BOT_PROPOSAL_BRIEF_STATES)[number];
export const BotProposalBriefStateSchema = z.enum(BOT_PROPOSAL_BRIEF_STATES);

export const BotProposalDraftSchema = z.strictObject({
  name: BotNameSchema,
  description: proposalDescriptionSchema.nullable().optional(),
  glyph: BotAgentGlyphSchema.optional(),
  pins: proposalProjectIdsSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  brief: z
    .string()
    .max(BOT_PROPOSAL_BRIEF_MAX_LENGTH)
    .refine((value) => value.trim().length > 0, 'Text must not be blank.')
    .optional(),
});

const botProposalPinChangeSchema = z
  .strictObject({
    add: proposalProjectIdsSchema.optional(),
    remove: proposalProjectIdsSchema.optional(),
  })
  .refine(
    (change) => (change.add?.length ?? 0) + (change.remove?.length ?? 0) > 0,
    'A pin change adds or removes at least one project.',
  )
  .refine(
    (change) =>
      !(change.add ?? []).some((candidate) =>
        (change.remove ?? []).includes(candidate),
      ),
    'A project is either added or removed, not both.',
  );

export const BotProposalPatchSchema = z
  .strictObject({
    name: BotNameSchema.optional(),
    description: proposalDescriptionSchema.nullable().optional(),
    glyph: BotAgentGlyphSchema.optional(),
    pins: botProposalPinChangeSchema.optional(),
    showInSidebar: z.boolean().optional(),
    pinnedToTop: z.boolean().optional(),
  })
  .refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    'A Bot patch names at least one field.',
  )
  .meta({ minProperties: 1 });

export const BotWakeCheckAutomationIdSchema = z.string().min(1).max(200);

export const BotWakeCheckCommandSchema = z
  .string()
  .max(BOT_WAKE_CHECK_MAX_LENGTH)
  .refine(
    (command) => command.trim() !== '',
    'A wake check is a command; use null to remove one.',
  );

export const BotWakeCheckChangeSchema = z.strictObject({
  kind: z.literal('wake_check'),
  botId: BotIdSchema,
  automationId: BotWakeCheckAutomationIdSchema,
  ifCommand: BotWakeCheckCommandSchema.nullable(),
  base: z.strictObject({
    ifCommandSha256: botHex64.nullable(),
    definitionSha256: botHex64,
  }),
});

export const BotWakeCheckRequestSchema = z.strictObject({
  kind: z.literal('wake_check'),
  botId: BotIdSchema,
  automationId: BotWakeCheckAutomationIdSchema,
  ifCommand: BotWakeCheckCommandSchema.nullable(),
});

export const BotBrowserProfileIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/u);

export const BOT_BROWSER_PROFILE_NAME_MAX_LENGTH = 100;

export const BotBrowserProfileNameSchema = z
  .string()
  .trim()
  .max(BOT_BROWSER_PROFILE_NAME_MAX_LENGTH)
  .refine((value) => value.trim() !== '', 'Enter a profile name.')
  .refine(
    (value) => !/[\p{Cc}\p{Cf}]/u.test(value),
    'A profile name is one line of visible text.',
  );

export const BotBrowserProfileChoiceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('own') }),
  z.strictObject({
    kind: z.literal('named'),
    profileId: BotBrowserProfileIdSchema,
  }),
  z.strictObject({
    kind: z.literal('new'),
    displayName: BotBrowserProfileNameSchema,
  }),
  z.strictObject({ kind: z.literal('per_task') }),
]);

export const BotBrowserProfileChangeSchema = z.strictObject({
  kind: z.literal('browser_profile'),
  botId: BotIdSchema,
  browserProfile: BotBrowserProfileChoiceSchema,
});

const botProposalSharedChangeMembers = [
  z.strictObject({ kind: z.literal('create'), draft: BotProposalDraftSchema }),
  z.strictObject({
    kind: z.literal('update'),
    botId: BotIdSchema,
    expectedRevision,
    patch: BotProposalPatchSchema,
  }),
  z.strictObject({
    kind: z.literal('instructions'),
    botId: BotIdSchema,
    edit: BotInstructionsEditSchema,
  }),
  BotBrowserProfileChangeSchema,
] as const;

export const BotProposalChangeSchema = z.discriminatedUnion('kind', [
  ...botProposalSharedChangeMembers,
  BotWakeCheckChangeSchema,
]);

export const BotProposalChangeRequestSchema = z.discriminatedUnion('kind', [
  ...botProposalSharedChangeMembers,
  BotWakeCheckRequestSchema,
]);

export const BotProposalBrowserProfileViewSchema = z.strictObject({
  choice: z.enum(['own', 'named', 'new', 'per_task']),
  profileName: z.string().max(256).nullable(),
  profileUnchecked: z.literal(true).optional(),
  newProfileKept: z.literal(true).optional(),
});

export const BotProposalWakeCheckViewSchema = z.strictObject({
  routineName: z.string().max(1024).nullable(),
  command: z
    .string()
    .max(BOT_WAKE_CHECK_MAX_LENGTH + 1024)
    .nullable(),
  replacesCheck: z.boolean(),
  previousCommand: z
    .string()
    .max(BOT_WAKE_CHECK_MAX_LENGTH * 8)
    .nullable(),
  previousCommandHidden: z.enum(['secret', 'changed']).nullable(),
});

const botProposalParts = z
  .array(z.enum(BOT_PROPOSAL_PARTS))
  .max(BOT_PROPOSAL_PARTS.length);

export const BotProposalSavedPartSchema = z.strictObject({
  saved: botProposalParts,
  rest: botProposalParts,
  restUnknown: z.boolean(),
});

export const BotProposalViewSchema = z.strictObject({
  proposalId: BotProposalIdSchema,
  kind: z.enum([
    'create',
    'update',
    'instructions',
    'wake_check',
    'browser_profile',
  ]),
  state: z.enum(['open', 'accepted', 'declined', 'expired']),
  botName: z.string().max(512).nullable(),
  name: z.string().max(512).optional(),
  description: z.string().max(2048).nullable().optional(),
  glyph: BotAgentGlyphSchema.optional(),
  pinsAdded: z.array(z.string().max(512)).max(BOT_PLACEMENT_MAX_PINS),
  pinsRemoved: z.array(z.string().max(512)).max(BOT_PLACEMENT_MAX_PINS),
  pinIds: z.array(z.string().max(512)).max(BOT_PLACEMENT_MAX_PINS).optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  brief: z.string().max(BOT_PROPOSAL_BRIEF_MAX_LENGTH).optional(),
  briefState: BotProposalBriefStateSchema.optional(),
  instructionsEdit: BotInstructionsEditSchema.optional(),
  wakeCheck: BotProposalWakeCheckViewSchema.optional(),
  browserProfile: BotProposalBrowserProfileViewSchema.optional(),
  expiresAt: botIsoTimestamp,
  acceptInterrupted: z.boolean(),
  refusal: BotProposalRefusalReasonSchema.nullable(),
  appliedWithoutAsking: z.boolean().optional(),
  undo: z.enum(['available', 'undone']).optional(),
  offersAlwaysAllow: z.boolean().optional(),
  createdBotId: BotIdSchema.optional(),
  savedPart: BotProposalSavedPartSchema.optional(),
});

export function botProposalSetUpCreateKey(proposalId: string): string {
  return `proposal-${proposalId}`;
}

export function botProposalSetUpRegistryKey(proposalId: string): string {
  return `bots.new:${botProposalSetUpCreateKey(proposalId)}`;
}

export const BotProposalCreateParamsSchema = z.strictObject({
  proposer: BotProposerSchema,
  change: BotProposalChangeRequestSchema,
  requestKey: z.string().min(1).max(512).optional(),
  admissionToken: z.string().min(1).max(128).optional(),
});

export const BotProposalCreateResultSchema = z.strictObject({
  proposalId: BotProposalIdSchema,
  applied: z
    .strictObject({
      proposalId: BotProposalIdSchema,
      botId: BotIdSchema,
      revision: z.number().int(),
    })
    .nullable(),
  savedPart: BotProposalSavedPartSchema.optional(),
});

export const BotRoutineUndoIdSchema = z
  .string()
  .regex(
    /^routine_undo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

export const BotRoutineUndoViewSchema = z.strictObject({
  state: z.enum(['available', 'open', 'undone']).nullable(),
  error: z
    .enum(['try_again', 'unavailable', 'undo_changed', 'undo_gone'])
    .nullable(),
});

export const BotProposalGetParamsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('view'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  z.strictObject({
    kind: z.literal('always_allow'),
  }),
  z.strictObject({
    kind: z.literal('routine_undo'),
    chatId: botChatId,
    undoId: BotRoutineUndoIdSchema,
  }),
]);

export const BotProposalGetResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('view'),
    view: BotProposalViewSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('always_allow'),
    enabled: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('routine_undo'),
    view: BotRoutineUndoViewSchema,
  }),
]);

export const BotProposalAnswerParamsSchema = z.discriminatedUnion('answer', [
  z.strictObject({
    answer: z.literal('accept'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
    alwaysAllow: z.boolean().optional(),
  }),
  z.strictObject({
    answer: z.literal('decline'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  z.strictObject({
    answer: z.literal('undo'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  z.strictObject({
    answer: z.literal('set_up'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  z.strictObject({
    answer: z.literal('undo_routine'),
    chatId: botChatId,
    undoId: BotRoutineUndoIdSchema,
  }),
  z.strictObject({
    answer: z.literal('set_always_allow'),
    enabled: z.boolean(),
  }),
]);

export const BotProposalAnswerResultSchema = z.strictObject({
  view: BotProposalViewSchema.nullable(),
  error: z
    .enum([
      'try_again',
      'outcome_unknown',
      'unavailable',
      'undo_changed',
      'undo_gone',
    ])
    .nullable(),
  routineUndo: BotRoutineUndoViewSchema.optional(),
});

export const BotListResultSchema = z.strictObject({
  bots: z.array(BotRecordSchema),
});

export const BotResultSchema = z.strictObject({ bot: BotRecordSchema });

const sharedContentHash = z.string().regex(/^[0-9a-f]{64}$/);
const sharedName = z.string().max(500);
const sharedNames = z.array(sharedName).max(256);

export const BotSharedUpdateStateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('none') }),
  z.strictObject({
    status: z.literal('available'),
    latestContentHash: sharedContentHash,
  }),
  z.strictObject({ status: z.literal('source-gone') }),
]);

export const BotSharedUpdatesCheckParamsSchema = z.strictObject({
  botId: BotIdSchema.optional(),
});

export const BotSharedUpdatesCheckResultSchema = z.strictObject({
  updates: z.record(z.string(), BotSharedUpdateStateSchema),
});

const sharedPartChange = {
  changed: z.boolean(),
  locallyEdited: z.boolean(),
};

export const BotSharedUpdateDiffSchema = z.strictObject({
  identity: z.strictObject(sharedPartChange),
  name: z
    .strictObject({
      before: sharedName,
      after: sharedName,
      result: z.enum(['replaced', 'kept', 'in_use']),
    })
    .optional(),
  instructions: z.strictObject({
    ...sharedPartChange,
    before: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    after: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  }),
  plugins: z.strictObject({
    changed: z.boolean(),
    known: z.boolean(),
    added: sharedNames,
    removed: sharedNames,
  }),
  routines: z.strictObject({
    added: sharedNames,
    changed: sharedNames,
    removed: sharedNames,
    locallyEdited: sharedNames,
    workflows: z.strictObject({
      added: sharedNames,
      changed: sharedNames,
      removed: sharedNames,
      textChanged: z.boolean(),
    }),
  }),
});

export const BotSharedUpdateReviewParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotSharedUpdateReviewResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ready'),
      latestContentHash: sharedContentHash,
      unfinished: z.boolean(),
      diff: BotSharedUpdateDiffSchema,
    }),
    z.strictObject({ status: z.literal('none') }),
    z.strictObject({
      status: z.literal('refused'),
      reason: z.enum([
        'experiment_off',
        'login_required',
        'not_found',
        'not_installable',
        'failed',
      ]),
    }),
  ],
);

export const BotSharedUpdateDismissParamsSchema = z.strictObject({
  botId: BotIdSchema,
  contentHash: sharedContentHash,
});

export const BotSharedUpdateDismissResultSchema = z.strictObject({
  dismissed: z.boolean(),
});

const botRetentionWriteDays = z
  .number()
  .int()
  .min(1)
  .max(MAX_ARCHIVE_RETENTION_DAYS)
  .nullable()
  .optional();

export const BOT_WORK_AT_ONCE_CHOICES = [1, 2, 3] as const;
export type BotWorkAtOnce = (typeof BOT_WORK_AT_ONCE_CHOICES)[number];
export const BOT_WORK_AT_ONCE_DEFAULT: BotWorkAtOnce = 1;

export function normalizeBotWorkAtOnce(value: unknown): BotWorkAtOnce {
  return (
    BOT_WORK_AT_ONCE_CHOICES.find((choice) => choice === value) ??
    BOT_WORK_AT_ONCE_DEFAULT
  );
}

const BotWorkAtOnceSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

export const BotHeldTasksListParamsSchema = z.strictObject({});

export const BotHeldTaskSchema = z.strictObject({
  botId: BotIdSchema,
  projectId: monitorTaskId,
  taskId: monitorTaskId,
  workAtOnce: BotWorkAtOnceSchema,
  firstMessage: z.string().optional(),
});

export const BotHeldTasksListResultSchema = z.strictObject({
  tasks: z.array(BotHeldTaskSchema),
});

const BotModeOverrideSchema = BotModeSchema.nullable();

export const BotSettingsGetParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotSettingsGetResultSchema = z.strictObject({
  instructions: z.strictObject({
    content: z.string(),
    revision: z.string(),
  }),
  archiveRetentionDays: z
    .number()
    .int()
    .min(0)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable(),
  autoArchiveDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable(),
  pluginSelections: CoreWorkspacePluginSelectionsSchema,
  workAtOnce: BotWorkAtOnceSchema,
  botMode: BotModeOverrideSchema,
  botModeIntroSeenAt: z.iso.datetime().nullable(),
  resumeAfterUsageLimits: z.boolean(),
  triggers: BotTriggerSettingsSchema,
  answersTelegram: z.boolean(),
  createdFromTemplate: BotTemplateProvenanceSchema.nullable(),
  checkIns: BotCheckInsSettingSchema,
  activeHours: BotActiveHoursSchema.nullable(),
  suggestionsPerDay: BotSuggestionsPerDaySchema,
});

export const BotTriggersGetParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotBrowserProfileSettingSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('own') }),
  z.strictObject({
    kind: z.literal('named'),
    profileId: BotBrowserProfileIdSchema,
  }),
  z.strictObject({ kind: z.literal('per_task') }),
]);

export const BotBrowserProfileGetParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotBrowserProfileGetResultSchema = z.strictObject({
  browserProfile: BotBrowserProfileSettingSchema,
});

export const BotCheckInsGetParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotCheckInsGetResultSchema = z.strictObject({
  checkIns: BotCheckInsSettingSchema,
  activeHours: BotActiveHoursSchema.nullable(),
  suggestionsPerDay: BotSuggestionsPerDaySchema,
});

export const BotTriggersGetResultSchema = z.strictObject({
  triggers: BotTriggerSettingsSchema,
  answersTelegram: z.boolean().optional(),
  createdFromTemplate: BotTemplateProvenanceSchema.nullable(),
});

export const BotSettingsSaveParamsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('instructions'),
    content: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH),
    revision: z.string().max(512),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('retention'),
    archiveRetentionDays: botRetentionWriteDays,
    autoArchiveDays: botRetentionWriteDays,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('plugins'),
    pluginSelections: CoreWorkspacePluginSelectionsSchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('workAtOnce'),
    workAtOnce: BotWorkAtOnceSchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('botMode'),
    botMode: BotModeOverrideSchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('resumeAfterUsageLimits'),
    resumeAfterUsageLimits: z.boolean(),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('answersTelegram'),
    answersTelegram: z.boolean(),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('checkIns'),
    enabled: z.boolean().optional(),
    dismissOffer: z.literal(true).optional(),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('activeHours'),
    activeHours: BotActiveHoursSchema.nullable(),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('suggestionsPerDay'),
    suggestionsPerDay: BotSuggestionsPerDaySchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('browserProfile'),
    browserProfile: BotBrowserProfileSettingSchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('botModeIntroSeen'),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('triggers'),
    change: BotTriggerChangeSchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('templateProvenance'),
    template: BotTemplateProvenanceSchema,
  }),
]);

export const BotSettingsSaveResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('instructions'),
    revision: z.string(),
  }),
  z.strictObject({
    kind: z.literal('retention'),
    archiveRetentionDays: z
      .number()
      .int()
      .min(0)
      .max(MAX_ARCHIVE_RETENTION_DAYS)
      .nullable(),
    autoArchiveDays: z
      .number()
      .int()
      .min(1)
      .max(MAX_ARCHIVE_RETENTION_DAYS)
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('plugins'),
    pluginSelections: CoreWorkspacePluginSelectionsSchema,
  }),
  z.strictObject({
    kind: z.literal('workAtOnce'),
    workAtOnce: BotWorkAtOnceSchema,
  }),
  z.strictObject({
    kind: z.literal('botMode'),
    botMode: BotModeOverrideSchema,
  }),
  z.strictObject({
    kind: z.literal('resumeAfterUsageLimits'),
    resumeAfterUsageLimits: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('answersTelegram'),
    answersTelegram: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('checkIns'),
    checkIns: BotCheckInsSettingSchema,
  }),
  z.strictObject({
    kind: z.literal('activeHours'),
    activeHours: BotActiveHoursSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('suggestionsPerDay'),
    suggestionsPerDay: BotSuggestionsPerDaySchema,
  }),
  z.strictObject({
    kind: z.literal('browserProfile'),
    browserProfile: BotBrowserProfileSettingSchema,
  }),
  z.strictObject({
    kind: z.literal('botModeIntroSeen'),
    botModeIntroSeenAt: z.iso.datetime(),
    recorded: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('triggers'),
    triggers: BotTriggerSettingsSchema,
  }),
  z.strictObject({
    kind: z.literal('templateProvenance'),
    createdFromTemplate: BotTemplateProvenanceSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('refused'),
    reason: z.enum([
      'settings_unreadable',
      'unsupported_definition_version',
      'unknown_browser_profile',
      'browser_profile_unreadable',
      'browser_profile_agent_access_off',
    ]),
  }),
]);

export const BotEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const BotEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const BotEventsItemSchema = z.strictObject({
  kind: z.enum([
    'registry_changed',
    'settings_changed',
    'monitors_changed',
    'updates_changed',
    'decisions_changed',
  ]),
  botId: BotIdSchema.optional(),
});

export const BotSharedUpdateApplyParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedLatestContentHash: sharedContentHash,
});

export const BotSharedUpdateApplyResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('applied') }),
  z.strictObject({
    status: z.literal('refused'),
    reason: z.enum([
      'experiment_off',
      'login_required',
      'not_found',
      'not_installable',
      'newer_version',
      'failed',
    ]),
  }),
]);
export type BotListParams = z.output<typeof BotListParamsSchema>;
export type BotGetParams = z.output<typeof BotGetParamsSchema>;
export type BotCreateParams = z.output<typeof BotCreateParamsSchema>;
export type BotUpdateParams = z.output<typeof BotUpdateParamsSchema>;
export type BotSetPinsParams = z.output<typeof BotSetPinsParamsSchema>;
export type BotPrimarySetParams = z.output<typeof BotPrimarySetParamsSchema>;
export type BotHomePrepareParams = z.output<typeof BotHomePrepareParamsSchema>;
export type BotHomePrepareResult = z.output<typeof BotHomePrepareResultSchema>;
export type BotDeleteParams = z.output<typeof BotDeleteParamsSchema>;
export type BotPlacementPatch = z.output<typeof BotPlacementPatchSchema>;
export type BotPlacementUpdateParams = z.output<
  typeof BotPlacementUpdateParamsSchema
>;
export type BotPlacementPinsSetParams = z.output<
  typeof BotPlacementPinsSetParamsSchema
>;
export type BotListResult = z.output<typeof BotListResultSchema>;
export type BotResult = z.output<typeof BotResultSchema>;
export type BotArchiveActivityKind = z.output<
  typeof BotArchiveActivityKindSchema
>;
export type BotArchiveStep = z.output<typeof BotArchiveStepSchema>;
export type BotArchiveParams = z.output<typeof BotArchiveParamsSchema>;
export type BotUnarchiveParams = z.output<typeof BotUnarchiveParamsSchema>;
export type BotArchiveProgressParams = z.output<
  typeof BotArchiveProgressParamsSchema
>;
export type BotArchiveResult = z.output<typeof BotArchiveResultSchema>;
export type BotArchiveProgressResult = z.output<
  typeof BotArchiveProgressResultSchema
>;
export type BotMonitor = z.output<typeof BotMonitorSchema>;
export type BotHeldTask = z.output<typeof BotHeldTaskSchema>;
export type BotHeldTasksListParams = z.output<
  typeof BotHeldTasksListParamsSchema
>;
export type BotHeldTasksListResult = z.output<
  typeof BotHeldTasksListResultSchema
>;
export type BotMonitorsListParams = z.output<
  typeof BotMonitorsListParamsSchema
>;
export type BotMonitorsListResult = z.output<
  typeof BotMonitorsListResultSchema
>;
export type BotMonitorStopParams = z.output<typeof BotMonitorStopParamsSchema>;
export type BotMonitorStopResult = z.output<typeof BotMonitorStopResultSchema>;
export type BotMonitorStartParams = z.output<
  typeof BotMonitorStartParamsSchema
>;
export type BotMonitorStartResult = z.output<
  typeof BotMonitorStartResultSchema
>;
export type BotChatTerminalEvent = z.output<typeof BotChatTerminalEventSchema>;
export type BotMonitorNotifyParams = z.output<
  typeof BotMonitorNotifyParamsSchema
>;
export type BotMonitorNotifyResult = z.output<
  typeof BotMonitorNotifyResultSchema
>;
export type BotProposer = z.output<typeof BotProposerSchema>;
export type BotInstructionsEdit = z.output<typeof BotInstructionsEditSchema>;
export type BotProposalDraft = z.output<typeof BotProposalDraftSchema>;
export type BotProposalPatch = z.output<typeof BotProposalPatchSchema>;
export type BotWakeCheckChange = z.output<typeof BotWakeCheckChangeSchema>;
export type BotBrowserProfileChoice = z.output<
  typeof BotBrowserProfileChoiceSchema
>;
export type BotBrowserProfileChange = z.output<
  typeof BotBrowserProfileChangeSchema
>;
export type BotProposalBrowserProfileView = z.output<
  typeof BotProposalBrowserProfileViewSchema
>;
export type BotWakeCheckRequest = z.output<typeof BotWakeCheckRequestSchema>;
export type BotProposalChange = z.output<typeof BotProposalChangeSchema>;
export type BotProposalChangeRequest = z.output<
  typeof BotProposalChangeRequestSchema
>;
export type BotProposalWakeCheckView = z.output<
  typeof BotProposalWakeCheckViewSchema
>;
export type BotProposalView = z.output<typeof BotProposalViewSchema>;
export type BotProposalCreateParams = z.output<
  typeof BotProposalCreateParamsSchema
>;
export type BotProposalCreateResult = z.output<
  typeof BotProposalCreateResultSchema
>;
export type BotProposalGetParams = z.output<typeof BotProposalGetParamsSchema>;
export type BotProposalGetResult = z.output<typeof BotProposalGetResultSchema>;
export type BotProposalAnswerParams = z.output<
  typeof BotProposalAnswerParamsSchema
>;
export type BotProposalAnswerResult = z.output<
  typeof BotProposalAnswerResultSchema
>;
export type BotSharedUpdateState = z.output<typeof BotSharedUpdateStateSchema>;
export type BotSharedUpdatesCheckParams = z.output<
  typeof BotSharedUpdatesCheckParamsSchema
>;
export type BotSharedUpdatesCheckResult = z.output<
  typeof BotSharedUpdatesCheckResultSchema
>;
export type BotSharedUpdateDiff = z.output<typeof BotSharedUpdateDiffSchema>;
export type BotSharedUpdateReviewParams = z.output<
  typeof BotSharedUpdateReviewParamsSchema
>;
export type BotSharedUpdateReviewResult = z.output<
  typeof BotSharedUpdateReviewResultSchema
>;
export type BotSharedUpdateDismissParams = z.output<
  typeof BotSharedUpdateDismissParamsSchema
>;
export type BotSharedUpdateDismissResult = z.output<
  typeof BotSharedUpdateDismissResultSchema
>;
export type BotSettingsGetParams = z.output<typeof BotSettingsGetParamsSchema>;
export type BotSettingsGetResult = z.output<typeof BotSettingsGetResultSchema>;
export type BotCheckInsGetParams = z.output<typeof BotCheckInsGetParamsSchema>;
export type BotCheckInsGetResult = z.output<typeof BotCheckInsGetResultSchema>;
export type BotTriggersGetParams = z.output<typeof BotTriggersGetParamsSchema>;
export type BotTriggersGetResult = z.output<typeof BotTriggersGetResultSchema>;
export type BotBrowserProfileSetting = z.output<
  typeof BotBrowserProfileSettingSchema
>;
export type BotBrowserProfileGetParams = z.output<
  typeof BotBrowserProfileGetParamsSchema
>;
export type BotBrowserProfileGetResult = z.output<
  typeof BotBrowserProfileGetResultSchema
>;
export type BotSettingsSaveParams = z.output<
  typeof BotSettingsSaveParamsSchema
>;
export type BotSettingsSaveResult = z.output<
  typeof BotSettingsSaveResultSchema
>;
export const BotMonitorRecordSchema = BotMonitorSchema;

export const BotMonitorFileSchema = z.strictObject({
  version: z.literal(1),
  monitors: z.array(BotMonitorRecordSchema),
});

export const BotProposalRecordSchema = z.strictObject({
  proposalId: BotProposalIdSchema,
  state: z.enum(['open', 'accepted', 'declined', 'expired']),
  proposer: BotProposerSchema,
  requestKey: botHex64.nullable(),
  fingerprint: botHex64,
  change: BotProposalChangeSchema,
  createdAt: botIsoTimestamp,
  expiresAt: botIsoTimestamp,
  acceptStartedAt: botIsoTimestamp.nullable(),
  acceptWrite: z
    .strictObject({
      beforeSha256: botHex64,
      afterSha256: botHex64,
    })
    .nullable()
    .optional(),
  acceptBase: z.number().int().nonnegative().nullable().optional(),
  saved: botProposalParts.optional(),
  acceptedBy: z.enum(['person', 'standing_choice']).optional(),
  closedAt: botIsoTimestamp.nullable(),
  result: z
    .strictObject({ botId: BotIdSchema, revision: z.number().int() })
    .nullable(),
  lastRefusal: z
    .strictObject({
      reason: BotProposalRefusalReasonSchema,
      at: botIsoTimestamp,
    })
    .nullable()
    .optional(),
  browserProfileMade: z.literal(true).optional(),
  notices: z
    .array(
      z.strictObject({
        noticeId: BotProposalNoticeIdSchema,
        outcome: z.enum(['accepted', 'declined', 'refused']),
        reason: BotProposalRefusalReasonSchema.nullable(),
        createdAt: botIsoTimestamp,
        deliveredAt: botIsoTimestamp.nullable(),
        skipped: z.boolean().optional(),
      }),
    )
    .max(BOT_PROPOSAL_MAX_NOTICES)
    .optional(),
  brief: z
    .strictObject({
      state: BotProposalBriefStateSchema,
      settledAt: botIsoTimestamp.nullable(),
    })
    .nullable()
    .optional(),
});

const BotProposalAutoApplySchema = z.strictObject({
  botId: BotIdSchema,
  botCreatedAt: botIsoTimestamp,
  grantedAt: botIsoTimestamp,
  proposalId: BotProposalIdSchema,
  scope: z.enum(['placement', 'instructions', 'details']).optional(),
});

export const BotProposalFileSchema = z.strictObject({
  version: z.union([
    z.literal(1),
    z.literal(2),
    z.literal(3),
    z.literal(4),
    z.literal(5),
  ]),
  proposals: z.array(BotProposalRecordSchema),
  autoApply: z
    .array(BotProposalAutoApplySchema)
    .max(BOT_PROPOSAL_MAX_AUTO_APPLY)
    .optional(),
});

export const BOT_ALWAYS_ALLOW_VERSION = 1;
export const BOT_ALWAYS_ALLOW_WRITERS = ['card', 'settings'] as const;
export type BotAlwaysAllowWriter = (typeof BOT_ALWAYS_ALLOW_WRITERS)[number];

export const BotAlwaysAllowFileSchema = z.strictObject({
  version: z.literal(BOT_ALWAYS_ALLOW_VERSION),
  enabled: z.boolean(),
  changedAt: botIsoTimestamp,
  changedBy: z.enum(BOT_ALWAYS_ALLOW_WRITERS),
  revision: z.number().int().nonnegative(),
});
export type BotAlwaysAllowFile = z.output<typeof BotAlwaysAllowFileSchema>;

export const BOT_CHANGE_UNDO_VERSION = 2;
export const BOT_CHANGE_UNDO_BOTS_ONLY_VERSION = 1;

const botUndoFieldsSchema = z.strictObject({
  name: BotNameSchema.optional(),
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
});

const botUndoProjectId = z.string().min(1);

export const BotChangeUndoSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('update'),
    before: botUndoFieldsSchema,
    after: botUndoFieldsSchema,
    pinned: z.array(botUndoProjectId),
    unpinned: z.array(
      z.strictObject({
        projectId: botUndoProjectId,
        at: z.number().int().nonnegative(),
      }),
    ),
  }),
  z.strictObject({
    kind: z.literal('instructions'),
    before: z.string(),
    afterSha256: botHex64,
  }),
]);

export const BotChangeUndoEntrySchema = z.strictObject({
  proposalId: BotProposalIdSchema,
  botId: BotIdSchema,
  botCreatedAt: botIsoTimestamp,
  appliedAt: botIsoTimestamp,
  undo: BotChangeUndoSchema.nullable(),
});

export const BotRoutineUndoEntrySchema = z.strictObject({
  undoId: BotRoutineUndoIdSchema,
  chatId: botChatId,
  botId: BotIdSchema,
  routineId: z.string().min(1),
  appliedAt: botIsoTimestamp,
  undo: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('create'), definitionSha256: botHex64 }),
      z.strictObject({ kind: z.literal('pause'), definitionSha256: botHex64 }),
      z.strictObject({
        kind: z.literal('update'),
        definitionSha256: botHex64,
        before: z.strictObject({
          name: z.string().min(1).optional(),
          enabled: z.boolean().optional(),
          schedule: z.record(z.string(), z.unknown()).optional(),
          action: z.record(z.string(), z.unknown()).optional(),
        }),
      }),
    ])
    .nullable(),
});

export const BotChangeUndoFileSchema = z.strictObject({
  version: z.union([
    z.literal(BOT_CHANGE_UNDO_BOTS_ONLY_VERSION),
    z.literal(BOT_CHANGE_UNDO_VERSION),
  ]),
  entries: z.array(BotChangeUndoEntrySchema),
  routines: z.array(BotRoutineUndoEntrySchema).optional(),
});

export type BotUndoFields = z.output<typeof botUndoFieldsSchema>;
export type BotChangeUndo = z.output<typeof BotChangeUndoSchema>;
export type BotUpdateUndo = Extract<BotChangeUndo, { kind: 'update' }>;
export type BotChangeUndoEntry = z.output<typeof BotChangeUndoEntrySchema>;
export type BotRoutineUndoEntry = z.output<typeof BotRoutineUndoEntrySchema>;
export type BotRoutineUndo = NonNullable<BotRoutineUndoEntry['undo']>;

export type BotEventsParams = z.output<typeof BotEventsParamsSchema>;
export type BotEventsOpenResult = z.output<typeof BotEventsOpenResultSchema>;
export type BotEventsItem = z.output<typeof BotEventsItemSchema>;
export type BotMonitorRecord = z.output<typeof BotMonitorRecordSchema>;
export type BotProposalRecord = z.output<typeof BotProposalRecordSchema>;
export type BotSharedUpdateApplyParams = z.output<
  typeof BotSharedUpdateApplyParamsSchema
>;
export type BotSharedUpdateApplyResult = z.output<
  typeof BotSharedUpdateApplyResultSchema
>;

export const BOT_LEGACY_MIGRATION_HANDOFF_MAX_LENGTH = 200_000;

export const BotLegacyMigrationTaskIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

export const BotLegacyMigrationStepSchema = z.enum([
  'admission',
  'create',
  'primary',
  'commit',
  'archive',
]);
export type BotLegacyMigrationStep = z.output<
  typeof BotLegacyMigrationStepSchema
>;

export const BotLegacyMigrationBotDraftSchema = z.strictObject({
  name: BotNameSchema,
  description: proposalDescriptionSchema.nullable(),
  glyph: BotGlyphWriteSchema.optional(),
  pins: projectIds,
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
});
export type BotLegacyMigrationBotDraft = z.output<
  typeof BotLegacyMigrationBotDraftSchema
>;

export const BotLegacyMigrationJournalBotSchema = z.strictObject({
  name: BotNameSchema,
  description: proposalDescriptionSchema.nullable(),
  glyph: BotGlyphSchema.optional(),
  pins: projectIds,
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
});
export type BotLegacyMigrationJournalBot = z.output<
  typeof BotLegacyMigrationJournalBotSchema
>;

export const BotLegacyMigrationRunParamsSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    taskId: BotLegacyMigrationTaskIdSchema,
    mode: z.literal('start'),
    handoffText: z.string().min(1).max(BOT_LEGACY_MIGRATION_HANDOFF_MAX_LENGTH),
    bot: BotLegacyMigrationBotDraftSchema,
  }),
  z.strictObject({
    taskId: BotLegacyMigrationTaskIdSchema,
    mode: z.literal('resume'),
    key: z.string().max(256),
  }),
  z.strictObject({
    taskId: BotLegacyMigrationTaskIdSchema,
    mode: z.literal('delivered'),
    botId: BotIdSchema,
  }),
]);
export type BotLegacyMigrationRunParams = z.output<
  typeof BotLegacyMigrationRunParamsSchema
>;

export const BotLegacyMigrationRunResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('done'),
      botId: BotIdSchema,
      chatId: z.string().min(1).max(256),
      handoffText: z
        .string()
        .min(1)
        .max(BOT_LEGACY_MIGRATION_HANDOFF_MAX_LENGTH),
    }),
    z.strictObject({ status: z.literal('delivered') }),
    z.strictObject({
      status: z.literal('failed'),
      step: BotLegacyMigrationStepSchema,
      reason: z.string().min(1).max(128),
    }),
    z.strictObject({
      status: z.literal('pending'),
      step: BotLegacyMigrationStepSchema,
    }),
  ],
);
export type BotLegacyMigrationRunResult = z.output<
  typeof BotLegacyMigrationRunResultSchema
>;

export const BotLegacyMigrationGetParamsSchema = z.strictObject({
  taskId: BotLegacyMigrationTaskIdSchema,
});
export type BotLegacyMigrationGetParams = z.output<
  typeof BotLegacyMigrationGetParamsSchema
>;

export const BotLegacyMigrationGetResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('none') }),
  z.strictObject({ state: z.literal('unreadable') }),
  z.strictObject({
    state: z.literal('journal'),
    key: z.string().min(8).max(128),
    handoffText: z.string().min(1).max(BOT_LEGACY_MIGRATION_HANDOFF_MAX_LENGTH),
    bot: BotLegacyMigrationJournalBotSchema,
    botId: BotIdSchema.optional(),
  }),
]);
export type BotLegacyMigrationGetResult = z.output<
  typeof BotLegacyMigrationGetResultSchema
>;

export const BotLegacyMigrationListingSchema = z.strictObject({
  taskId: BotLegacyMigrationTaskIdSchema,
  botName: BotNameSchema,
  botId: BotIdSchema.optional(),
});
export type BotLegacyMigrationListing = z.output<
  typeof BotLegacyMigrationListingSchema
>;

export const BotLegacyMigrationListParamsSchema = z.strictObject({});
export type BotLegacyMigrationListParams = z.output<
  typeof BotLegacyMigrationListParamsSchema
>;

export const BotLegacyMigrationListResultSchema = z.strictObject({
  migrations: z.array(BotLegacyMigrationListingSchema),
});
export type BotLegacyMigrationListResult = z.output<
  typeof BotLegacyMigrationListResultSchema
>;

export const BotLegacyMigrationBotCreateRequestSchema = z.strictObject({
  idempotencyKey: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable(),
  glyph: BotGlyphSchema.optional(),
  pins: projectIds,
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
});
export type BotLegacyMigrationBotCreateFields = z.output<
  typeof BotLegacyMigrationBotCreateRequestSchema
>;

export const BotLegacyMigrationJournalSchema = z
  .strictObject({
    version: z.literal(1),
    taskId: z.string().min(1).max(256),
    phase: z.enum(['creating', 'created', 'ready', 'archiving']),
    handoffText: z.string().min(1).max(BOT_LEGACY_MIGRATION_HANDOFF_MAX_LENGTH),
    create: BotLegacyMigrationBotCreateRequestSchema,
    botId: BotIdSchema.optional(),
    chatId: z.string().min(1).max(256).optional(),
    updatedAt: z.iso.datetime(),
  })
  .refine(
    (journal) =>
      (journal.phase === 'creating' || journal.botId !== undefined) &&
      (journal.phase === 'creating' ||
        journal.phase === 'created' ||
        journal.chatId !== undefined),
  );
export type BotLegacyMigrationJournal = z.output<
  typeof BotLegacyMigrationJournalSchema
>;

const shareCustomBotId = BotIdSchema.refine((id) => id !== APP_ADVISOR_BOT_ID);
const shareTargetId = z.string().min(1).max(256);
const sharePublicShareId = z.string().min(1).max(256).nullable();
const shareReviewedAccountId = z.string().min(1).max(512);

export const BotShareIncludeSchema = z.strictObject({
  plugins: z.boolean(),
  routines: z.boolean(),
});

export const BotShareStateRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  include: BotShareIncludeSchema.optional(),
});

export const BotShareRecordRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  recordOnly: z.literal(true),
});

export const BotSharePublishRequestSchema = z
  .strictObject({
    botId: shareCustomBotId,
    audience: z.enum(['team', 'organization', 'public']),
    teamId: shareTargetId.optional(),
    organizationId: shareTargetId.optional(),
    include: BotShareIncludeSchema,
    expectedContentHash: z.string().min(1).max(256).optional(),
    expectedUpdatedAt: z.string().min(1).max(64).optional(),
    expectedPublicShareId: sharePublicShareId.optional(),
    expectedSharedBotId: shareTargetId.optional(),
    expectedAccountId: shareReviewedAccountId,
    previewContentHash: z.string().min(1).max(256),
    update: z.literal(true).optional(),
  })
  .refine(
    (request) =>
      (request.expectedContentHash === undefined) ===
        (request.expectedUpdatedAt === undefined) &&
      (request.expectedContentHash === undefined) ===
        (request.expectedPublicShareId === undefined) &&
      (request.expectedContentHash === undefined ||
        request.expectedSharedBotId !== undefined),
  );

export const BotShareRetryLinkRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  retryPublicLink: z.literal(true),
  expectedSharedBotId: shareTargetId,
  expectedAccountId: shareReviewedAccountId,
  expectedContentHash: z.string().min(1).max(256),
  expectedUpdatedAt: z.string().min(1).max(64),
  expectedPublicShareId: sharePublicShareId,
});

export const BotShareStopRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  expectedSharedBotId: shareTargetId.nullable(),
  forget: z.literal(true).optional(),
  forDelete: z.literal(true).optional(),
});

function sharedBotShape<T extends object>(): z.ZodCustom<T, T> {
  return canopyJsonObjectSchemaWithin<T>(SHARED_BOT_SHAPE_MAX_BYTES);
}

const SHARED_BOT_SHAPE_MAX_BYTES = 16 * 1024 * 1024;

const shareExclusionReason = z.enum([
  'local-only',
  'not-in-catalog',
  'not-set-up',
  'project-target',
  'if-command',
  'one-time',
  'workflow',
  'agent-limits',
  'needs-plugin',
  'plan-only',
  'approval-mode',
  'too-many',
  'not-installable',
]);

export const BotShareExclusionSchema = z.strictObject({
  kind: z.enum(['plugin', 'routine']),
  id: z.string().max(512).optional(),
  label: z.string().max(1_048_576),
  reason: shareExclusionReason,
  detail: z.string().max(1_048_576).optional(),
});

export const BOT_SHARE_MAX_BUILDS = 4;

export const BotShareBuildSchema = z.strictObject({
  include: BotShareIncludeSchema,
  built: z.discriminatedUnion('ok', [
    z.strictObject({
      ok: z.literal(true),
      document: sharedBotShape<SharedBotDocument>(),
      excluded: z.array(BotShareExclusionSchema).max(65_536),
    }),
    z.strictObject({
      ok: z.literal(false),
      refusal: z.enum([
        'not_allowed',
        'settings_unreadable',
        'experiment_off',
        'unknown_bot',
        'archived',
        'not_contained',
        'failed',
      ]),
      message: z.string().max(4096),
    }),
  ]),
});

const shareBuilds = z.array(BotShareBuildSchema).max(BOT_SHARE_MAX_BUILDS);

export const BotShareStateParamsSchema = z.strictObject({
  request: z.union([BotShareRecordRequestSchema, BotShareStateRequestSchema]),
  builds: shareBuilds,
});

const shareView = z.strictObject({
  sharedBotId: z.string(),
  audience: z.enum(['team', 'organization', 'public']),
  publishedAt: z.string(),
  includePlugins: z.boolean(),
  includeRoutines: z.boolean(),
  link: z.string().nullable(),
});

const shareFailureReason = z.enum(BOT_SHARE_FAILURE_REASONS);

export const BotShareStateResultSchema = z.union([
  z.strictObject({ sharedBotId: z.string().nullable() }),
  z.strictObject({
    share: shareView.nullable(),
    remote: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('none') }),
      z.strictObject({
        status: z.literal('ok'),
        summary: sharedBotShape<SharedBotSummary>(),
      }),
      z.strictObject({ status: z.literal('unconfirmed') }),
      z.strictObject({ status: z.literal('unavailable') }),
      z.strictObject({
        status: z.literal('other_account'),
        message: z.string(),
      }),
    ]),
    include: BotShareIncludeSchema,
    currentContentHash: z.string(),
    changedSinceShared: z.boolean(),
    document: sharedBotShape<SharedBotDocument>(),
    published: sharedBotShape<SharedBotDocument>().optional(),
    excluded: z.array(BotShareExclusionSchema).readonly(),
    screening: sharedBotShape<SharedBotScreeningResult>(),
    notice: z.literal('earlier_share_cancelled').optional(),
    earlierShareFailure: z
      .strictObject({ reason: shareFailureReason, message: z.string() })
      .optional(),
  }),
]);

export const BotSharePublishParamsSchema = z.strictObject({
  request: z.union([
    BotShareRetryLinkRequestSchema,
    BotSharePublishRequestSchema,
  ]),
  builds: shareBuilds,
});

export const BotSharePublishResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    share: shareView,
    publicLinkFailed: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: shareFailureReason,
    message: z.string(),
    findings: z
      .array(sharedBotShape<BotContentFinding>())
      .readonly()
      .optional(),
    savedShare: shareView.optional(),
  }),
]);

export const BotShareStopParamsSchema = z.strictObject({
  request: BotShareStopRequestSchema,
});

export const BotShareStopResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: shareFailureReason,
    message: z.string(),
  }),
]);

export const BotShareDeletionParamsSchema = z.discriminatedUnion('call', [
  z.strictObject({
    call: z.literal('takeDeleteAcceptance'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    call: z.literal('stopForDelete'),
    botId: BotIdSchema,
    acceptUnreadable: z.boolean(),
  }),
]);

export const BotShareDeletionResultSchema = z.discriminatedUnion('call', [
  z.strictObject({
    call: z.literal('takeDeleteAcceptance'),
    accepted: z.boolean(),
  }),
  z.strictObject({
    call: z.literal('stopForDelete'),
    stopped: BotShareStopResultSchema,
  }),
]);

export type BotRoutineUndoView = z.output<typeof BotRoutineUndoViewSchema>;
export type BotShareBuild = z.output<typeof BotShareBuildSchema>;
export type BotSharePublishRequest = z.output<
  typeof BotSharePublishRequestSchema
>;
export type BotShareStateParams = z.output<typeof BotShareStateParamsSchema>;
export type BotShareStateResult = z.output<typeof BotShareStateResultSchema>;
export type BotSharePublishParams = z.output<
  typeof BotSharePublishParamsSchema
>;
export type BotSharePublishResult = z.output<
  typeof BotSharePublishResultSchema
>;
export type BotShareStopParams = z.output<typeof BotShareStopParamsSchema>;
export type BotShareStopResult = z.output<typeof BotShareStopResultSchema>;
export type BotShareDeletionParams = z.output<
  typeof BotShareDeletionParamsSchema
>;
export type BotShareDeletionResult = z.output<
  typeof BotShareDeletionResultSchema
>;

const shareImportSourceId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const BotShareImportSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('public'),
    externalId: shareImportSourceId,
  }),
  z.strictObject({
    kind: z.literal('shared'),
    sharedBotId: shareImportSourceId,
  }),
]);

export const BotShareResolvedSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('public'),
    externalId: shareImportSourceId,
    linkId: shareImportSourceId.optional(),
  }),
  z.strictObject({
    kind: z.literal('shared'),
    sharedBotId: shareImportSourceId,
  }),
]);

export const BotShareInspectImportRequestSchema = z.strictObject({
  source: BotShareImportSourceSchema,
});

export const BotShareImportRequestSchema = z.strictObject({
  source: BotShareImportSourceSchema,
  expectedContentHash: sharedContentHash,
  addAnotherCopy: z.boolean(),
  idempotencyKey: z
    .string()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/),
  reviewerDigest: sharedContentHash.nullable(),
  linkAudience: z.enum(['PUBLIC', 'TEAM', 'ORGANIZATION']).optional(),
  routinesConsent: z
    .strictObject({
      contentHash: sharedContentHash,
      routineIds: z
        .array(z.string().min(1).max(SHARED_BOT_MAX_ROUTINE_ID_LENGTH))
        .max(SHARED_BOT_MAX_ROUTINES),
    })
    .optional(),
  installMissing: z
    .strictObject({
      reviewedMissingRefs: z
        .array(z.string().min(1))
        .max(Math.floor(SHARED_BOT_MAX_BYTES / 16))
        .refine(
          (keys) =>
            keys.reduce((total, key) => total + key.length, 0) <=
            2 * SHARED_BOT_MAX_BYTES,
        ),
      install: z.boolean(),
    })
    .optional(),
  openBotId: shareCustomBotId.optional(),
});

export const BotShareInspectImportParamsSchema = z.strictObject({
  request: BotShareInspectImportRequestSchema,
});

export const BotShareImportParamsSchema = z.strictObject({
  request: BotShareImportRequestSchema,
});

const shareImportFailureReason = z.enum([
  'experiment_off',
  'login_required',
  'account_changed',
  'not_found',
  'not_installable',
  'name_conflict',
  'archived_copy',
  'failed',
]);

const botShareImportRefusalSchema = z.strictObject({
  status: z.literal('refused'),
  reason: shareImportFailureReason,
  message: z.string(),
});

const botShareImportInspectionShape = {
  document: sharedBotShape<SharedBotDocument>(),
  authorUsername: z.string().nullable(),
  contentHash: sharedContentHash,
  missingRefs: z.array(z.string()).readonly().nullable(),
  uninstallableRefs: z.array(z.string()).readonly(),
  existingBotIds: z.array(BotIdSchema).readonly(),
  archivedBotIds: z.array(BotIdSchema).readonly(),
  pendingImport: z.boolean(),
  botsEnabled: z.boolean(),
  reviewerDigest: sharedContentHash.nullable(),
  signedIn: z.boolean(),
};

export const BotSharePluginInstallFailureSchema = z.enum([
  'occupied',
  'not_found',
  'ambiguous',
  'not_offered',
  'install_failed',
  'unsupported_source',
  'revision_unavailable',
]);

export const BotSharePluginOutcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    key: z.string(),
    outcome: z.literal('installed'),
  }),
  z.strictObject({
    key: z.string(),
    outcome: z.literal('kept'),
  }),
  z.strictObject({
    key: z.string(),
    outcome: z.literal('failed'),
    reason: BotSharePluginInstallFailureSchema,
  }),
]);

export const BotShareInspectImportResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ready'),
      ...botShareImportInspectionShape,
    }),
    botShareImportRefusalSchema,
  ],
);

export const BotShareImportResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('imported'),
    outcome: z.enum(['created', 'existing']),
    botId: BotIdSchema,
    finishedEarlierAdd: z.boolean(),
    source: BotShareResolvedSourceSchema,
    routinesCreated: z.number().int().nonnegative(),
    pluginOutcomes: z.array(BotSharePluginOutcomeSchema).readonly(),
  }),
  z.strictObject({
    status: z.literal('changed'),
    ...botShareImportInspectionShape,
  }),
  z.strictObject({
    status: z.literal('plugins_changed'),
    ...botShareImportInspectionShape,
  }),
  botShareImportRefusalSchema,
]);

export type BotShareInspectImportParams = z.output<
  typeof BotShareInspectImportParamsSchema
>;
export type BotShareInspectImportResult = z.output<
  typeof BotShareInspectImportResultSchema
>;
export type BotShareImportParams = z.output<typeof BotShareImportParamsSchema>;
export type BotShareImportResult = z.output<typeof BotShareImportResultSchema>;
