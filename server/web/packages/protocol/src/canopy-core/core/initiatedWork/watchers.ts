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
import { BotTurnOriginsSchema } from '../bots/approvals';
import { WATCHER_STORE_GRANT } from './watcher-store';

export const CORE_INITIATED_WORK_WATCHER_GRANTS = {
  read: 'core.initiatedWork.watcher.read',
  write: 'core.initiatedWork.watcher.write',
} as const;

const ID = z.string().min(1).max(512);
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
export const WATCHER_REQUEST_MAX_ENTRIES = 1_000;
const JSON_OBJECT = boundedRecord(
  WatcherJsonObjectSchema,
  WATCHER_REQUEST_MAX_ENTRIES,
);
const FOLLOW_UP = z.string().max(8000).optional();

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

export const WatcherReportSchema = z.strictObject({
  accepted: z.boolean(),
  report: z.string().max(1_000_000),
  failure: z
    .strictObject({ code: z.string().max(256), message: z.string() })
    .optional(),
});
export type WatcherReport = z.output<typeof WatcherReportSchema>;

export const WatcherCreateRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('setup'), input: JSON_OBJECT }),
  z.strictObject({
    kind: z.literal('github'),
    input: JSON_OBJECT,
    repoId: ID.optional(),
  }),
  z.strictObject({
    kind: z.literal('command'),
    command: z.string().min(1).max(16384),
    intervalSeconds: z.number().int().min(5).max(3600),
    maxAttempts: z.number().int().min(1).max(100),
    repoId: ID.optional(),
    followUpInstruction: FOLLOW_UP,
  }),
  z.strictObject({
    kind: z.literal('wakeup'),
    delaySeconds: z.number().int().min(60).max(3600),
    followUpInstruction: FOLLOW_UP,
  }),
]);
export type WatcherCreateRequest = z.output<typeof WatcherCreateRequestSchema>;

export const WatcherBotTurnSchema = z.strictObject({
  origins: BotTurnOriginsSchema,
  target: z
    .strictObject({
      projectId: ID,
      worktreeId: ID,
      cwd: z.string().min(1).max(32_768).optional(),
    })
    .optional(),
});
export type WatcherBotTurn = z.output<typeof WatcherBotTurnSchema>;

export const WatcherCreateParamsSchema = z.strictObject({
  recipient: WatcherRecipientSchema,
  request: WatcherCreateRequestSchema,
  createdBy: ID.optional(),
  chatTurn: z.boolean().optional(),
  botTurn: WatcherBotTurnSchema.optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const WatcherListParamsSchema = z.strictObject({
  recipient: WatcherRecipientSchema,
  search: JSON_OBJECT,
  botTurn: z.literal(true).optional(),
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
