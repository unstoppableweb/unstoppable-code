import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { WATCHER_STORE_GRANT } from './watcher-store';

export const CORE_INITIATED_WORK_WATCHER_GRANTS = {
  read: 'core.initiatedWork.watcher.read',
  write: 'core.initiatedWork.watcher.write',
} as const;

const ID = z.string().min(1).max(512);
/**
 * A watcher tool's input as JSON: at most ten watchers with their labels and
 * follow-up instructions, so far above the 32 KiB error-details bound.
 */
export const WATCHER_REQUEST_JSON_MAX_BYTES = 262_144;
const WATCHER_JSON = canopyJsonValueSchemaWithin(
  WATCHER_REQUEST_JSON_MAX_BYTES,
);
export const WatcherJsonObjectSchema = z
  .record(z.string(), WATCHER_JSON)
  .refine(
    (value) =>
      JSON.stringify(value).length <= WATCHER_REQUEST_JSON_MAX_BYTES &&
      new TextEncoder().encode(JSON.stringify(value)).length <=
        WATCHER_REQUEST_JSON_MAX_BYTES,
    'A watcher request is too large.',
  );
/** The most top-level keys a watcher request's JSON may hold (CAN-9223). */
export const WATCHER_REQUEST_MAX_ENTRIES = 1_000;
const JSON_OBJECT = boundedRecord(
  WatcherJsonObjectSchema,
  WATCHER_REQUEST_MAX_ENTRIES,
);
const FOLLOW_UP = z.string().max(8000).optional();

/**
 * The chat a watcher notifies: its project, worktree and chat, and for a
 * managed delegate, the delegation that is its only recipient. The host
 * supplies it from the calling session, never from tool input.
 */
export const WatcherRecipientSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  chatId: ID,
  delegation: z
    .strictObject({
      delegationId: ID,
      description: z.string().max(512).optional(),
      depth: z.number().int().min(0).optional(),
    })
    .optional(),
});
export type WatcherRecipient = z.output<typeof WatcherRecipientSchema>;

/** What a watcher request reports back to the agent that made it. */
export const WatcherReportSchema = z.strictObject({
  accepted: z.boolean(),
  /** The agent-facing report: the watcher catalog, setup or delete result. */
  report: z.string().max(1_000_000),
  /** An integration failure the host may surface as a reconnect prompt. */
  failure: z
    .strictObject({ code: z.string().max(256), message: z.string() })
    .optional(),
});
export type WatcherReport = z.output<typeof WatcherReportSchema>;

export const WatcherCreateRequestSchema = z.discriminatedUnion('kind', [
  /** SetupWatchers: catalog watchers (pipeline, hook, chat, automation). */
  z.strictObject({ kind: z.literal('setup'), input: JSON_OBJECT }),
  /** WatchGitHubItems: workflow runs or pull requests. */
  z.strictObject({
    kind: z.literal('github'),
    input: JSON_OBJECT,
    /** The calling session's selected repository, for repository resolution. */
    repoId: ID.optional(),
  }),
  /**
   * WatchCommand: a repeat-safe probe the host runs in the session's
   * directory, which it resolves from the recipient (CAN-6031).
   */
  z.strictObject({
    kind: z.literal('command'),
    command: z.string().min(1).max(16384),
    intervalSeconds: z.number().int().min(5).max(3600),
    maxAttempts: z.number().int().min(1).max(100),
    /** The calling session's selected repository. */
    repoId: ID.optional(),
    followUpInstruction: FOLLOW_UP,
  }),
  /** ScheduleWakeup: one wakeup after a delay. */
  z.strictObject({
    kind: z.literal('wakeup'),
    delaySeconds: z.number().int().min(60).max(3600),
    followUpInstruction: FOLLOW_UP,
  }),
]);
export type WatcherCreateRequest = z.output<typeof WatcherCreateRequestSchema>;

export const WatcherCreateParamsSchema = z.strictObject({
  recipient: WatcherRecipientSchema,
  request: WatcherCreateRequestSchema,
  /** The tool call that asked for the watchers; the service records it as their creator. */
  createdBy: ID.optional(),
  /**
   * The calling session's Bot mode declaration (CAN-10162 C4): true only
   * when it runs a real chat tab's turn. The host supplies it from the
   * session, never from tool input. Absent is false.
   */
  chatTurn: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const WatcherListParamsSchema = z.strictObject({
  recipient: WatcherRecipientSchema,
  /** SearchWatchers input: catalog query and active-watcher paging. */
  search: JSON_OBJECT,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WatcherDeleteParamsSchema = z.strictObject({
  recipient: WatcherRecipientSchema,
  watcherIds: z.array(z.string().min(1).max(256)).min(1).max(20),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const WatcherFiringHoldParamsSchema = z.strictObject({
  scope: z.enum(['worktree', 'standalone']),
  projectId: ID,
  worktreeId: ID,
  chatId: ID,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WatcherFiringHoldParams = z.output<
  typeof WatcherFiringHoldParamsSchema
>;

export const WatcherFiringHoldResultSchema = z.strictObject({
  ok: z.literal(true),
});
export type WatcherFiringHoldResult = z.output<
  typeof WatcherFiringHoldResultSchema
>;

export const WatcherDeliveryAcknowledgeParamsSchema = z.strictObject({
  watcherId: ID,
  deliveryId: ID,
  stage: z.enum(['received', 'completed']).optional(),
  ok: z.boolean(),
  error: z.string().max(4_096).optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WatcherDeliveryAcknowledgeParams = z.output<
  typeof WatcherDeliveryAcknowledgeParamsSchema
>;

export const WatcherDeliveryAcknowledgeResultSchema = z.strictObject({
  ok: z.literal(true),
  acknowledged: z.boolean(),
});
export type WatcherDeliveryAcknowledgeResult = z.output<
  typeof WatcherDeliveryAcknowledgeResultSchema
>;

const BASE = {
  plane: 'core',
  domain: 'initiatedWork',
  version: 1,
  placement: 'core-only',
} as const;

// Served on core-daemon to the launching desktop's proven peer (CAN-9910)
// and on the desktop dispatcher for in-process agent tool tests (CAN-5994).
// The web core does not serve these operations.
export const CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.initiatedWork.watcher.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_INITIATED_WORK_WATCHER_GRANTS.read],
      params: WatcherListParamsSchema,
      result: WatcherReportSchema,
      error: inherentOperationErrorSchema([
        'core.initiatedWork.watcher.unavailable',
      ]),
    }),
  });

export const CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.initiatedWork.watcher.create': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_INITIATED_WORK_WATCHER_GRANTS.write],
      params: WatcherCreateParamsSchema,
      result: WatcherReportSchema,
      error: keyedOperationErrorSchema([
        'core.initiatedWork.watcher.unavailable',
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
    }),
    'core.initiatedWork.watcher.delete': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_INITIATED_WORK_WATCHER_GRANTS.write],
      params: WatcherDeleteParamsSchema,
      result: WatcherReportSchema,
      error: keyedOperationErrorSchema([
        'core.initiatedWork.watcher.unavailable',
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
    }),
  });

// Served on core-daemon to the launching desktop's proven peer under
// WATCHER_STORE_GRANT (CAN-9910): firing-hold coordination and delivery
// acknowledgement for App Advisor watchers.
export const CORE_WATCHER_CONTROL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.initiatedWork.watcher.firingHold.set': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [WATCHER_STORE_GRANT],
      params: WatcherFiringHoldParamsSchema,
      result: WatcherFiringHoldResultSchema,
      error: inherentOperationErrorSchema([
        'core.initiatedWork.watcher.unavailable',
      ]),
    }),
    'core.initiatedWork.watcher.firingHold.release': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [WATCHER_STORE_GRANT],
      params: WatcherFiringHoldParamsSchema,
      result: WatcherFiringHoldResultSchema,
      error: inherentOperationErrorSchema([
        'core.initiatedWork.watcher.unavailable',
      ]),
    }),
    'core.initiatedWork.watcher.delivery.acknowledge': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [WATCHER_STORE_GRANT],
      params: WatcherDeliveryAcknowledgeParamsSchema,
      result: WatcherDeliveryAcknowledgeResultSchema,
      error: inherentOperationErrorSchema([
        'core.initiatedWork.watcher.unavailable',
      ]),
    }),
  });

export type WatcherListParams = z.output<typeof WatcherListParamsSchema>;
export type WatcherCreateParams = z.output<typeof WatcherCreateParamsSchema>;
export type WatcherDeleteParams = z.output<typeof WatcherDeleteParamsSchema>;
