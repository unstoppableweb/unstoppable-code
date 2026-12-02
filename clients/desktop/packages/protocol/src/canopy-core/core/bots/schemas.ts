import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  BotDescriptionSchema,
  BotGlyphSchema,
  BotIdSchema,
  BotNameSchema,
  BotRecordSchema,
} from './record';

const projectId = z.string().min(1).max(512);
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

export const BotCreateParamsSchema = z.strictObject({
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  pins: projectIds.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  _meta: BotKeyedRequestMetadataSchema,
});

const BotUpdatePatchBaseSchema = z.strictObject({
  name: BotNameSchema.optional(),
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
});

/**
 * A patch names at least one field; pins have their own instruction. One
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
export const BotArchiveParamsSchema = z.strictObject({ botId: BotIdSchema });

/** Unarchive one custom Bot; an active Bot is returned as is. */
export const BotUnarchiveParamsSchema = BotArchiveParamsSchema;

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

export const BotListResultSchema = z.strictObject({
  bots: z.array(BotRecordSchema),
});

export const BotResultSchema = z.strictObject({ bot: BotRecordSchema });

export type BotListParams = z.output<typeof BotListParamsSchema>;
export type BotGetParams = z.output<typeof BotGetParamsSchema>;
export type BotCreateParams = z.output<typeof BotCreateParamsSchema>;
export type BotUpdateParams = z.output<typeof BotUpdateParamsSchema>;
export type BotSetPinsParams = z.output<typeof BotSetPinsParamsSchema>;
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
export type BotMonitorsListParams = z.output<
  typeof BotMonitorsListParamsSchema
>;
export type BotMonitorsListResult = z.output<
  typeof BotMonitorsListResultSchema
>;
export type BotMonitorStopParams = z.output<typeof BotMonitorStopParamsSchema>;
export type BotMonitorStopResult = z.output<typeof BotMonitorStopResultSchema>;
