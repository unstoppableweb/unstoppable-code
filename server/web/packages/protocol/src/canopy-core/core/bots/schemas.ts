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

/** Maximum project IDs supplied in one Bot pin write. */
export const BOT_PLACEMENT_MAX_PINS = 256;
const projectIds = z.array(projectId).max(BOT_PLACEMENT_MAX_PINS);

/** The request metadata required by every keyed Bot registry instruction. */
export const BotKeyedRequestMetadataSchema =
  CanopyRequestMetadataSchema.required({ idempotencyKey: true });

/** No filters are defined; notably, deleted records are never listed. */
export const BotListParamsSchema = z.strictObject({});

export const BotGetParamsSchema = z.strictObject({ botId: BotIdSchema });

/** New Bot setup checks only the proposed project IDs, never the job or chat. */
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
  /** CAN-10681: Electron main stamps the selected context; a caller's is replaced. */
  ownerScope: BotOwnerScopeSchema.optional(),
  _meta: BotKeyedRequestMetadataSchema,
});

const BotUpdatePatchBaseSchema = z.strictObject({
  name: BotNameSchema.optional(),
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  /** CAN-10681: a custom Bot's scope; refused for the default Bot. */
  ownerScope: BotOwnerScopeSchema.optional(),
  /**
   * CAN-10684: stored pins a move unpins, in the same write as its
   * `ownerScope`. Drop only: each must be a stored pin, and it is refused
   * without `ownerScope`. Adding pins stays `core.bots.pins.set`.
   */
  unpin: projectIds.min(1).optional(),
});

/**
 * A patch names at least one field; pins are added by their own instruction. One
 * object with every field optional, so a patch with several fields matches
 * exactly one schema; `minProperties` carries the rule into the catalog.
 */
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

/**
 * A sidebar placement patch (`core.bots.placement.update`): where the Bot
 * shows for the person, never its identity. Names at least one field.
 */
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

/** The person's ordered project pins of one Bot (`core.bots.placement.pins.set`). */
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

/**
 * Name a Bot's Primary chat (`core.bots.primary.set`, CAN-9910): a repair of
 * a Bot with no Primary, or a handoff to another chat. Fenced by the stored
 * `primaryRevision`, so a repair and a handoff can never both win.
 */
export const BotPrimarySetParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedPrimaryRevision: expectedRevision,
  primaryChatId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
});

/** BOTS-56: the kinds of activity an archive stops, in the order it stops them. */
export const BOT_ARCHIVE_ACTIVITY_KINDS = [
  'schedules',
  'workflow_runs',
  'queued_messages',
  'turns',
  'watchers',
] as const;

export const BotArchiveActivityKindSchema = z.enum(BOT_ARCHIVE_ACTIVITY_KINDS);

/** One progress step of an archive: what is being stopped and how much is left. */
export const BotArchiveStepSchema = z.strictObject({
  kind: BotArchiveActivityKindSchema,
  status: z.enum(['pending', 'stopping', 'stopped', 'failed']),
  /** How many were running when this step started; 0 while pending. */
  found: z.number().int().nonnegative(),
  /** How many are still running; 0 once stopped. */
  remaining: z.number().int().nonnegative(),
  /** Why the step failed, in words a person can act on; null otherwise. */
  reason: z.string().min(1).max(500).nullable(),
});

/**
 * Archive one custom Bot (BOTS-56). Converges: an archived Bot is returned
 * as is, and a second call while an archive runs joins it.
 */
export const BotArchiveParamsSchema = z.strictObject({
  botId: BotIdSchema,
  /**
   * CAN-9988: the person's "Stop sharing too?" choice. Only `false` keeps
   * the Bot's share; `true` or no choice stops it before the archive.
   */
  stopSharing: z.boolean().optional(),
});

/** Unarchive one custom Bot; an active Bot is returned as is. */
export const BotUnarchiveParamsSchema = z.strictObject({ botId: BotIdSchema });

export const BotArchiveProgressParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotArchiveResultSchema = z.strictObject({
  bot: BotRecordSchema,
  /** Every step, all `stopped`; empty when the Bot was already archived. */
  steps: z.array(BotArchiveStepSchema),
});

export const BotArchiveProgressResultSchema = z.strictObject({
  /** The running archive's steps, or null when none is running. */
  steps: z.array(BotArchiveStepSchema).nullable(),
});

/**
 * The person's view of Bot monitors (BOTS-21): every monitor of a live Bot,
 * for the sidebar creator mark and the monitor listings.
 */
export const BotMonitorsListParamsSchema = z.strictObject({});

const monitorTaskId = z.string().min(1).max(512);

/** One active monitor: a Bot following one project task. */
export const BotMonitorSchema = z.strictObject({
  botId: BotIdSchema,
  projectId: monitorTaskId,
  taskId: monitorTaskId,
  title: z.string().max(512).nullable(),
  /** `creation`: the Bot created the task; `bot`: the Bot started it later. */
  startedBy: z.enum(['creation', 'bot']),
  startedAt: z.iso.datetime({ offset: true }),
});

export const BotMonitorsListResultSchema = z.strictObject({
  monitors: z.array(BotMonitorSchema),
});

/** The person stops one Bot's monitor of one task. Converges. */
export const BotMonitorStopParamsSchema = z.strictObject({
  botId: BotIdSchema,
  projectId: monitorTaskId,
  taskId: monitorTaskId,
});

export const BotMonitorStopResultSchema = z.strictObject({
  state: z.enum(['stopped', 'not_monitoring']),
});

/** Maximum characters kept in a Bot monitor's task title. */
export const BOT_MONITOR_TITLE_MAX = 512;

export const BOT_MONITOR_STARTED_BY = ['creation', 'bot'] as const;

/** Starts monitoring one project task for a live Bot (`core.bots.monitors.start`). */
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

/** Canonical chat terminal payload forwarded to Bot monitors and task-result delivery. */
export const BotChatTerminalEventSchema = z.strictObject({
  eventId: z.string().min(1).max(512),
  address: botChatTerminalAddressSchema,
  sourceInputId: z.string().max(512),
  occurredAt: z.string().min(1).max(128),
  disposition: z.enum(['completed', 'interrupted', 'error', 'no_output']),
  endReason: z.enum(['unaccepted', 'abandoned']).optional(),
  resumesInputIds: z.array(z.string().min(1).max(512)).max(128).optional(),
});

/**
 * Owner-only delivery and lifecycle hook for Bot monitors and background
 * task-result delivery (`core.bots.monitors.notify`).
 */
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

/** Definite refusals of a Bot proposal accept that the person can act on. */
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

/** CAN-9952: the most characters a new Bot's brief may hold. */
export const BOT_PROPOSAL_BRIEF_MAX_LENGTH = 20_000;

/**
 * CAN-9952: where a new Bot's brief is. `pending` until its Primary chat
 * holds it (`sent`), refused it (`not_delivered`), or it can't be known
 * whether it arrived (`unknown`).
 */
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
] as const;

export const BotProposalChangeSchema = z.discriminatedUnion('kind', [
  ...botProposalSharedChangeMembers,
  BotWakeCheckChangeSchema,
]);

export const BotProposalChangeRequestSchema = z.discriminatedUnion('kind', [
  ...botProposalSharedChangeMembers,
  BotWakeCheckRequestSchema,
]);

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

/** What a change that was only partly applied saved (CAN-9969). */
export const BotProposalSavedPartSchema = z.strictObject({
  saved: botProposalParts,
  rest: botProposalParts,
  restUnknown: z.boolean(),
});

export const BotProposalViewSchema = z.strictObject({
  proposalId: BotProposalIdSchema,
  kind: z.enum(['create', 'update', 'instructions', 'wake_check']),
  state: z.enum(['open', 'accepted', 'declined', 'expired']),
  botName: z.string().max(512).nullable(),
  name: z.string().max(512).optional(),
  description: z.string().max(2048).nullable().optional(),
  glyph: BotAgentGlyphSchema.optional(),
  pinsAdded: z.array(z.string().max(512)).max(BOT_PLACEMENT_MAX_PINS),
  pinsRemoved: z.array(z.string().max(512)).max(BOT_PLACEMENT_MAX_PINS),
  /** CAN-10626: a create's project ids, which the New Bot setup prefills. */
  pinIds: z.array(z.string().max(512)).max(BOT_PLACEMENT_MAX_PINS).optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  brief: z.string().max(BOT_PROPOSAL_BRIEF_MAX_LENGTH).optional(),
  briefState: BotProposalBriefStateSchema.optional(),
  instructionsEdit: BotInstructionsEditSchema.optional(),
  wakeCheck: BotProposalWakeCheckViewSchema.optional(),
  expiresAt: botIsoTimestamp,
  acceptInterrupted: z.boolean(),
  refusal: BotProposalRefusalReasonSchema.nullable(),
  appliedWithoutAsking: z.boolean().optional(),
  /** CAN-9953: whether that change can be undone, or was. */
  undo: z.enum(['available', 'undone']).optional(),
  /** CAN-9953: main offers "Always allow" on this card. */
  offersAlwaysAllow: z.boolean().optional(),
  /**
   * The Bot an accepted create made, while it exists: without a card
   * (CAN-9953), on Apply, or in the New Bot setup (CAN-10626).
   */
  createdBotId: BotIdSchema.optional(),
  /** CAN-9969: what a change that was only partly applied did. */
  savedPart: BotProposalSavedPartSchema.optional(),
});

/**
 * CAN-10626: the idempotency key the New Bot setup creates a chat proposal's
 * Bot under. Every setup of one proposal uses it, so the registry keeps at
 * most one Bot for it; core reads that Bot back by the same key.
 */
export function botProposalSetUpCreateKey(proposalId: string): string {
  return `proposal-${proposalId}`;
}

/**
 * The registry key that create is saved under: main's New Bot route prefixes
 * its keys with `bots.new:` (`createBotAsPerson`).
 */
export function botProposalSetUpRegistryKey(proposalId: string): string {
  return `bots.new:${botProposalSetUpCreateKey(proposalId)}`;
}

/** Records an agent's Bot proposal (`core.bots.proposals.create`). */
export const BotProposalCreateParamsSchema = z.strictObject({
  proposer: BotProposerSchema,
  change: BotProposalChangeRequestSchema,
  requestKey: z.string().min(1).max(512).optional(),
  /** Opaque per-call admission token verified at the daemon write boundary via `owner.bots.proposal.checkAdmission`. */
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
  /** CAN-9969: set when only part of it could be applied without a card. */
  savedPart: BotProposalSavedPartSchema.optional(),
});

export const BotRoutineUndoIdSchema = z
  .string()
  .regex(
    /^routine_undo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

/**
 * CAN-9953: whether a card-free routine change can be taken back here.
 * `open`: a paused routine the person turns on in its own settings.
 */
export const BotRoutineUndoViewSchema = z.strictObject({
  state: z.enum(['available', 'open', 'undone']).nullable(),
  error: z
    .enum(['try_again', 'unavailable', 'undo_changed', 'undo_gone'])
    .nullable(),
});

/** Reads a Bot proposal card view, a routine-change undo view, or the person's Always allow switch (`core.bots.proposals.get`). */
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

/** Records the person's accept, decline, set-up or undo answer, undoes a routine change, or sets the Always allow switch (`core.bots.proposals.answer`). */
export const BotProposalAnswerParamsSchema = z.discriminatedUnion('answer', [
  z.strictObject({
    answer: z.literal('accept'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
    /** CAN-9953: also turn Always allow on; only where the card offers it. */
    alwaysAllow: z.boolean().optional(),
  }),
  z.strictObject({
    answer: z.literal('decline'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  /** CAN-9953: only on a change that applied without a card. */
  z.strictObject({
    answer: z.literal('undo'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  /**
   * CAN-10626: the person set this create proposal up in the New Bot setup.
   * Core closes it with the Bot saved under the proposal's own create key
   * (`botProposalSetUpRegistryKey`), never a Bot the caller names; nothing
   * else is written.
   */
  z.strictObject({
    answer: z.literal('set_up'),
    chatId: botChatId,
    proposalId: BotProposalIdSchema,
  }),
  /** CAN-9953: Undo, Turn off or Resume on a card-free routine change. */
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
  /** Set for `answer: 'undo_routine'`: the updated routine-undo view. */
  routineUndo: BotRoutineUndoViewSchema.optional(),
});

export const BotListResultSchema = z.strictObject({
  bots: z.array(BotRecordSchema),
});

export const BotResultSchema = z.strictObject({ bot: BotRecordSchema });

/**
 * CAN-9529: a shared Bot's copy and a newer version of its share. Desktop
 * serves these for the person's own windows only.
 */
const sharedContentHash = z.string().regex(/^[0-9a-f]{64}$/);
const sharedName = z.string().max(500);
const sharedNames = z.array(sharedName).max(256);

/**
 * `source-gone`: the share stopped, or this account can no longer see it.
 * The copy keeps working and shows nothing.
 */
export const BotSharedUpdateStateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('none') }),
  z.strictObject({
    status: z.literal('available'),
    latestContentHash: sharedContentHash,
  }),
  z.strictObject({ status: z.literal('source-gone') }),
]);

/** One copy, or every copy on this computer when `botId` is omitted. */
export const BotSharedUpdatesCheckParamsSchema = z.strictObject({
  botId: BotIdSchema.optional(),
});

export const BotSharedUpdatesCheckResultSchema = z.strictObject({
  /** By Bot id; a Bot not added from a share is absent. */
  updates: z.record(z.string(), BotSharedUpdateStateSchema),
});

const sharedPartChange = {
  /** The creator changed this part since the version added. */
  changed: z.boolean(),
  /** The person changed it on this computer since then (a heuristic). */
  locallyEdited: z.boolean(),
};

/** What an update would change on the copy, as Review update shows it. */
export const BotSharedUpdateDiffSchema = z.strictObject({
  /** Description and icon. */
  identity: z.strictObject(sharedPartChange),
  /**
   * S7c: present when the creator renamed the Bot, or an unfinished Update
   * wrote a name that this version changes back. Absent for a copy added
   * before S7b, which recorded no shared name. `replaced`: the copy
   * takes the new name (or already has it). `kept`: the person named the
   * copy themselves. `in_use`: another Bot here has the new name.
   */
  name: z
    .strictObject({
      before: sharedName,
      after: sharedName,
      result: z.enum(['replaced', 'kept', 'in_use']),
    })
    .optional(),
  instructions: z.strictObject({
    ...sharedPartChange,
    /**
     * S7c: the copy's text now, which Update replaces, when `changed`.
     * Absent when both texts together exceed the instructions limit.
     */
    before: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    /**
     * S7b: the new text when `changed`, so the person reads what their
     * chats will follow before Update writes it.
     */
    after: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  }),
  /** Plugin names. An update never changes the copy's own plugin picks. */
  plugins: z.strictObject({
    changed: z.boolean(),
    /** False for a copy added before CAN-9529: `added` is then every plugin. */
    known: z.boolean(),
    added: sharedNames,
    removed: sharedNames,
  }),
  /** Routine names: chat routines, then workflow routines (CAN-9550). */
  routines: z.strictObject({
    added: sharedNames,
    changed: sharedNames,
    removed: sharedNames,
    /** Chat and workflow routines alike. */
    locallyEdited: sharedNames,
    workflows: z.strictObject({
      added: sharedNames,
      /** Only those Update rewrites, so each is turned off and held again. */
      changed: sharedNames,
      removed: sharedNames,
      /**
       * A changed one's workflow gets new text, which also turns off and
       * holds every schedule the person made for that workflow.
       */
      textChanged: z.boolean(),
    }),
  }),
});

export const BotSharedUpdateReviewParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

/**
 * `none`: the copy already is the share's version. `refused` names why with
 * a closed reason, never the server's text.
 */
export const BotSharedUpdateReviewResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ready'),
      latestContentHash: sharedContentHash,
      /** S7c: an Update of this copy started and hasn't finished. */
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

/** Not now: hide this version of the update. */
export const BotSharedUpdateDismissParamsSchema = z.strictObject({
  botId: BotIdSchema,
  contentHash: sharedContentHash,
});

export const BotSharedUpdateDismissResultSchema = z.strictObject({
  /**
   * False when nothing was saved: the hash is not the version this computer
   * last read, or the copy changed since that read.
   */
  dismissed: z.boolean(),
});

const botRetentionWriteDays = z
  .number()
  .int()
  .min(1)
  .max(MAX_ARCHIVE_RETENTION_DAYS)
  .nullable()
  .optional();

/** CAN-10100: how many tasks a Bot may run at once; 1 unless set. */
export const BOT_WORK_AT_ONCE_CHOICES = [1, 2, 3] as const;
export type BotWorkAtOnce = (typeof BOT_WORK_AT_ONCE_CHOICES)[number];
export const BOT_WORK_AT_ONCE_DEFAULT: BotWorkAtOnce = 1;

/** A Bot's Work at once as stored: only 1, 2 or 3; anything else is 1. */
export function normalizeBotWorkAtOnce(value: unknown): BotWorkAtOnce {
  return (
    BOT_WORK_AT_ONCE_CHOICES.find((choice) => choice === value) ??
    BOT_WORK_AT_ONCE_DEFAULT
  );
}

const BotWorkAtOnceSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

/**
 * CAN-10290 S3: the Bot tasks the desktop holds until their Bot has a free
 * slot, for the Waiting line and row status. Desktop main only.
 */
export const BotHeldTasksListParamsSchema = z.strictObject({});

/**
 * One held task and its Bot's Work at once now. `firstMessage`: the held
 * first message's text, shown greyed as queued in the task's chat
 * (CAN-10389); absent while a held worktree has no message yet.
 */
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

/** CAN-10151: a Bot's own mode, or `null` to use the default. */
const BotModeOverrideSchema = BotModeSchema.nullable();

/** Read a custom Bot's settings and managed instructions (`core.bots.settings.get`). */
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
  /** CAN-10161: when the one-time Autopilot card first showed, or `null`. */
  botModeIntroSeenAt: z.iso.datetime().nullable(),
  /** CAN-10174: whether the Bot continues on its own after a usage limit. */
  resumeAfterUsageLimits: z.boolean(),
  /** CAN-10216: what starts the Bot from Linear, GitHub or a webhook. */
  triggers: BotTriggerSettingsSchema,
  /** CAN-10495: whether the Bot answers Telegram messages that name it. */
  answersTelegram: z.boolean(),
  /** CAN-10491: the template the Bot was created from, or `null`. */
  createdFromTemplate: BotTemplateProvenanceSchema.nullable(),
  /** Whether the Bot checks in on due work, and when Not now was chosen. */
  checkIns: BotCheckInsSettingSchema,
  /** When the Bot may check in or suggest; `null` is any time. */
  activeHours: BotActiveHoursSchema.nullable(),
  /** Unprompted suggestions a check-in may offer per rolling 24 hours. */
  suggestionsPerDay: BotSuggestionsPerDaySchema,
});

/**
 * CAN-10646: read any live Bot's triggers (`core.bots.triggers.get`), the
 * default Bot's included. Only the fields every Bot owns in its Bot
 * settings file: `answersTelegram` is absent for the default Bot, which
 * answers every Telegram message no other Bot takes rather than opting in.
 * `triggers.webhook.webhookId` is the webhook's capability, so the read is
 * owner-only; Remote Control's projection strips it.
 */
export const BotTriggersGetParamsSchema = z.strictObject({
  botId: BotIdSchema,
});

export const BotTriggersGetResultSchema = z.strictObject({
  triggers: BotTriggerSettingsSchema,
  answersTelegram: z.boolean().optional(),
  createdFromTemplate: BotTemplateProvenanceSchema.nullable(),
});

/** Save one section of a custom Bot's settings or instructions (`core.bots.settings.save`). */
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
  /** CAN-10174: Resume after usage limits. */
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('resumeAfterUsageLimits'),
    resumeAfterUsageLimits: z.boolean(),
  }),
  /** CAN-10495: Answer Telegram messages; sets a value, never toggles. */
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('answersTelegram'),
    answersTelegram: z.boolean(),
  }),
  /**
   * Turns check-ins on or off, or records Not now on the chat's offer (the
   * writer stamps the time; the first time stays). Neither changes nothing.
   */
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('checkIns'),
    enabled: z.boolean().optional(),
    dismissOffer: z.literal(true).optional(),
  }),
  /** When the Bot may check in or suggest; `null` is any time. */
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
  /**
   * CAN-10161: records that the one-time Autopilot card showed. The writer
   * stamps the time; a Bot already recorded keeps its first time.
   */
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('botModeIntroSeen'),
  }),
  /**
   * CAN-10216: one change to the Bot's triggers, applied to the stored
   * value inside the write; the reply is every trigger as saved.
   */
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('triggers'),
    change: BotTriggerChangeSchema,
  }),
  /**
   * CAN-10491: records the template a new Bot was created from. CAN-10567:
   * the snapshot main resolved, written as given once its shape checks; a
   * Bot that already records one keeps it as stored.
   */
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
    kind: z.literal('botModeIntroSeen'),
    botModeIntroSeenAt: z.iso.datetime(),
    /** True only when this save recorded it; false when it already was. */
    recorded: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('triggers'),
    triggers: BotTriggerSettingsSchema,
  }),
  /** The provenance stored after the save, whichever write recorded it. */
  z.strictObject({
    kind: z.literal('templateProvenance'),
    createdFromTemplate: BotTemplateProvenanceSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('refused'),
    reason: z.enum(['settings_unreadable', 'unsupported_definition_version']),
  }),
]);

/** Stream of Bot registry and settings change notices (`core.bots.events`). */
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
  ]),
  botId: BotIdSchema.optional(),
});

/** Update: write the version Review showed (CAN-9529 S7b). */
export const BotSharedUpdateApplyParamsSchema = z.strictObject({
  botId: BotIdSchema,
  expectedLatestContentHash: sharedContentHash,
});

/**
 * `applied`: the copy is that version now (also for a replay).
 * `newer_version`: the share moved since Review; nothing was written.
 * `failed`: the update stopped part way, or nothing could be written; it is
 * still offered and Update finishes it.
 */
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
export type BotTriggersGetParams = z.output<typeof BotTriggersGetParamsSchema>;
export type BotTriggersGetResult = z.output<typeof BotTriggersGetResultSchema>;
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
  /**
   * CAN-9969: the parts saved so far; gone once all of it is. Empty when an
   * earlier try may have saved something and that can't be known.
   */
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
  /**
   * CAN-9952: the new Bot's brief, owed to its Primary chat once the person
   * accepted a create that carries one. `pending` until the target holds it
   * (`sent`), refused it (`not_delivered`), or the bound ran out (`unknown`).
   */
  brief: z
    .strictObject({
      state: BotProposalBriefStateSchema,
      settledAt: botIsoTimestamp.nullable(),
    })
    .nullable()
    .optional(),
});

/**
 * A per-Bot "Don't ask again" choice of an older build (CAN-8702, CAN-8925).
 * Parsed so its file still loads; nothing reads it (CAN-9953).
 */
const BotProposalAutoApplySchema = z.strictObject({
  botId: BotIdSchema,
  botCreatedAt: botIsoTimestamp,
  grantedAt: botIsoTimestamp,
  proposalId: BotProposalIdSchema,
  scope: z.enum(['placement', 'instructions', 'details']).optional(),
});

export const BotProposalFileSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  proposals: z.array(BotProposalRecordSchema),
  autoApply: z
    .array(BotProposalAutoApplySchema)
    .max(BOT_PROPOSAL_MAX_AUTO_APPLY)
    .optional(),
});

/** CAN-9953: owner-only "Always allow Bot changes" switch file schema. */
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

/**
 * CAN-9953: owner-only undo file. What each Bot or routine change that
 * applied without a card replaced, kept beside the proposals. It says
 * version 1 until it holds a routine change, so a build that knows only Bot
 * changes keeps using it until then and never sets it aside afterwards.
 */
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
    /** The changed fields as they were, and as the change saved them. */
    before: botUndoFieldsSchema,
    after: botUndoFieldsSchema,
    /** Projects the change pinned. */
    pinned: z.array(botUndoProjectId),
    /** Projects it unpinned, each with its place in the list then. */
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
  /** The proposal that applied; its record holds what changed. */
  proposalId: BotProposalIdSchema,
  botId: BotIdSchema,
  /** A Bot made later under the same ID is not the Bot that changed. */
  botCreatedAt: botIsoTimestamp,
  appliedAt: botIsoTimestamp,
  /** Null once undone: the line then says so for as long as it is shown. */
  undo: BotChangeUndoSchema.nullable(),
});

/**
 * CAN-9953: a Bot's routine change that applied without a card. core-daemon
 * owns the undo store; Electron main restores the routine on request.
 */
export const BotRoutineUndoEntrySchema = z.strictObject({
  undoId: BotRoutineUndoIdSchema,
  /** The chat whose line offers it. */
  chatId: botChatId,
  /** The Bot that made the change. */
  botId: BotIdSchema,
  routineId: z.string().min(1),
  appliedAt: botIsoTimestamp,
  /**
   * What undo needs: the routine's digest as the change left it, and for an
   * edit the old values of what it changed. Null once undone.
   */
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
          // Checked by the routine validators when undo writes them back.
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

/** Longest handoff text carried by a legacy Orchestrator task migration (CAN-9553). */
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

/** Bot fields sent when starting a legacy task migration (enforces glyph write rule). */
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

/** Bot fields read back from a persisted migration journal (lenient glyph schema). */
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

/** Journaled Bot create request shape; keeps lenient `BotGlyphSchema` for older journals. */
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

/** Persisted v1 journal schema for legacy Orchestrator task migration (CAN-9553). */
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

/*
 * Sharing a Bot (CAN-9525) on core-daemon (CAN-9910): `core.bots.share.*`.
 * The requests are the Share dialog's own (`@canopy/protocol/bots/share-
 * desktop`), checked here and again by the state machine that serves them
 * (`@canopy/core-runtime/node/bots/share/handlers`).
 */

/** The default Bot is never shared. */
const shareCustomBotId = BotIdSchema.refine((id) => id !== APP_ADVISOR_BOT_ID);
const shareTargetId = z.string().min(1).max(256);
// Rule V: the reviewed public link, or null when the review saw none.
const sharePublicShareId = z.string().min(1).max(256).nullable();
// Rule N (c): the signed-in account the dialog reviewed under.
const shareReviewedAccountId = z.string().min(1).max(512);

export const BotShareIncludeSchema = z.strictObject({
  plugins: z.boolean(),
  routines: z.boolean(),
});

export const BotShareStateRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  include: BotShareIncludeSchema.optional(),
});

/** Rule N (a′): only the share record, for the Archive and Delete stop gate. */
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
    // Rule N: the share the dialog reviewed. Alone (no reviewed cloud
    // copy), it is Share again over an earlier share that didn't finish
    // (rule Q″): that record's pending create.
    expectedSharedBotId: shareTargetId.optional(),
    expectedAccountId: shareReviewedAccountId,
    previewContentHash: z.string().min(1).max(256),
    // Rule U′: Publish update of the share named above; it never creates.
    update: z.literal(true).optional(),
  })
  // Rule V: the reviewed cloud copy is all four parts, or none was
  // reviewed (the share's id may then still name a pending create).
  .refine(
    (request) =>
      (request.expectedContentHash === undefined) ===
        (request.expectedUpdatedAt === undefined) &&
      (request.expectedContentHash === undefined) ===
        (request.expectedPublicShareId === undefined) &&
      (request.expectedContentHash === undefined ||
        request.expectedSharedBotId !== undefined),
  );

/** Rule R2: a link retry carries the version the dialog reviewed. */
export const BotShareRetryLinkRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  retryPublicLink: z.literal(true),
  expectedSharedBotId: shareTargetId,
  expectedAccountId: shareReviewedAccountId,
  expectedContentHash: z.string().min(1).max(256),
  expectedUpdatedAt: z.string().min(1).max(64),
  expectedPublicShareId: sharePublicShareId,
});

/**
 * Rule N: Stop and Forget carry the share the dialog reviewed, or null when
 * it saw a record it couldn't read.
 */
export const BotShareStopRequestSchema = z.strictObject({
  botId: shareCustomBotId,
  expectedSharedBotId: shareTargetId.nullable(),
  forget: z.literal(true).optional(),
  forDelete: z.literal(true).optional(),
});

/**
 * A shape `@canopy/protocol/bots` defines and its reader checks: the shared
 * Bot document (`validateSharedBotDocument`), a cloud row, a screening; at
 * most a shared Bot's own size limit.
 */
function sharedBotShape<T extends object>(): z.ZodCustom<T, T> {
  return canopyJsonObjectSchemaWithin<T>(SHARED_BOT_SHAPE_MAX_BYTES);
}

/**
 * Twice a shared Bot document's own limit (SHARED_BOT_MAX_BYTES, 8 MiB):
 * room for the row around it. The document's limit is checked by its reader.
 */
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
  // An automation's name, which the Automations page doesn't cap tighter.
  label: z.string().max(1_048_576),
  reason: shareExclusionReason,
  detail: z.string().max(1_048_576).optional(),
});

/** At most one copy per include choice: two choices of two parts each. */
export const BOT_SHARE_MAX_BUILDS = 4;

/**
 * One copy Electron main built from the Bot's own files for one include
 * choice (main reads its Automations to build it), or why it couldn't, as
 * the in-process build throws it: `not_allowed` (the default Bot, or not a
 * custom Bot), `settings_unreadable` (rule U), a Bot availability guard
 * refusal (Bots off, the Bot gone or archived, a link in its folder), or
 * any other failure with its words.
 */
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

/**
 * The Share dialog's read (rule Q″ may fence an earlier create, so it is an
 * instruction), or the record-only read (rule N a′).
 */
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

/** Share, Publish update, or the public link's retry (rule R2). */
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

/**
 * CAN-9594: a delete's share steps, in the Bot's share queue, for a delete
 * the daemon doesn't run itself (Electron main's in-process owner):
 * whether the person accepted an unreadable record in the Delete dialog
 * (it counts once), and the stop of the share the record holds.
 */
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

/*
 * Adding a shared Bot (CAN-9527) on core-daemon (CAN-9910):
 * `core.bots.share.inspectImport` and `core.bots.share.import`.
 */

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
  // CAN-9652 Rule I: the account the review was read as; null signed out.
  reviewerDigest: sharedContentHash.nullable(),
  linkAudience: z.enum(['PUBLIC', 'TEAM', 'ORGANIZATION']).optional(),
  // CAN-9819: the routines the dialog listed with "Turn on routines" ticked.
  routinesConsent: z
    .strictObject({
      contentHash: sharedContentHash,
      routineIds: z
        .array(z.string().min(1).max(SHARED_BOT_MAX_ROUTINE_ID_LENGTH))
        .max(SHARED_BOT_MAX_ROUTINES),
    })
    .optional(),
  // CAN-9774: the missing set the review listed, and Install missing plugins.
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
  // CAN-10048: "Open it" names the copy it opens; creates nothing.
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
