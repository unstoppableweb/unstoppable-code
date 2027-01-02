import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_EXECUTION_GRANTS = {
  read: 'core.execution.read',
} as const;

export const CORE_EXECUTION_CHAT_TURNS_REVISION = 2 as const;

export const CORE_EXECUTION_FAMILIES = [
  'pipeline',
  'script',
  'terminal',
] as const;

export const CORE_EXECUTION_GROUP_IDS = [
  'app',
  'browser',
  'codex',
  'claude',
  'chat',
  'pipelines',
  'terminal',
  'scripts',
  'other',
] as const;

export const CORE_EXECUTION_ITEM_KINDS = [
  'electron-main',
  'electron-renderer',
  'electron-utility',
  'electron-gpu',
  'in-app-browser',
  'codex-app-server-pool',
  'pipeline-execution',
  'pipeline-step',
  'chat-provider',
  'terminal',
  'script',
  'hook',
  'other',
] as const;

export const CORE_EXECUTION_LIMITS = {
  id: 512,
  label: 4096,
  reason: 1024,
  error: 1024,
  metadataType: 64,
} as const;

const id = z.string().min(1).max(CORE_EXECUTION_LIMITS.id);
const label = z.string().max(CORE_EXECUTION_LIMITS.label);
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);
const bytes = z.number().min(0);
const cpuPercent = z.number().min(0);
const pid = z.number().int().min(0);

export const CoreExecutionFamilyStatusSchema = z.strictObject({
  active: count,
  pending: count,
  maxActive: z.number().int().min(0).nullable(),
  blocked: z.boolean(),
});

export const CoreExecutionFamiliesSchema = z.strictObject({
  pipeline: CoreExecutionFamilyStatusSchema,
  script: CoreExecutionFamilyStatusSchema,
  terminal: CoreExecutionFamilyStatusSchema,
});

export const CoreExecutionItemSchema = z.strictObject({
  id,
  parentId: id.optional(),
  kind: z.enum(CORE_EXECUTION_ITEM_KINDS),
  groupId: z.enum(CORE_EXECUTION_GROUP_IDS),
  label,
  pid: pid.optional(),
  ppid: pid.optional(),
  processGroupId: pid.optional(),
  cpuPercent,
  memoryRssBytes: bytes,
  processCount: count,
  startedAt: timestamp.optional(),
  status: z.enum(['running', 'idle', 'exited', 'unknown']),
  metadataType: z
    .string()
    .min(1)
    .max(CORE_EXECUTION_LIMITS.metadataType)
    .optional(),
});

export const CoreExecutionGroupSchema = z.strictObject({
  id: z.enum(CORE_EXECUTION_GROUP_IDS),
  label,
  cpuPercent,
  memoryRssBytes: bytes,
  processCount: count,
  items: z.array(CoreExecutionItemSchema),
});

export const CoreExecutionChatTurnsSchema = z.strictObject({
  active: count,
  maxActive: z.number().int().min(0).nullable(),
  full: z.boolean(),
});

export const CoreExecutionStatusSchema = z.strictObject({
  sampledAt: timestamp,
  cpuPercent,
  memoryRssBytes: bytes,
  processCount: count,
  pressure: z.strictObject({
    level: z.enum(['unknown', 'ok', 'warning', 'critical']),
    reasons: z.array(z.string().max(CORE_EXECUTION_LIMITS.reason)),
    warningMemoryBytes: bytes,
    criticalMemoryBytes: bytes,
  }),
  groups: z.array(CoreExecutionGroupSchema),
  families: CoreExecutionFamiliesSchema,
  memoryGuardBlocked: z.boolean(),
  chatTurns: CoreExecutionChatTurnsSchema.optional(),
  error: z.string().max(CORE_EXECUTION_LIMITS.error).optional(),
});

export const CoreExecutionStatusGetParamsSchema = z.strictObject({
  chatTurns: z.literal(true).optional(),
});
export const CoreExecutionStatusGetResultSchema = z.strictObject({
  status: CoreExecutionStatusSchema,
});

export const CoreExecutionStatusEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  chatTurns: z.literal(true).optional(),
});
export const CoreExecutionStatusEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const CoreExecutionStatusEventsItemSchema = z.strictObject({
  status: CoreExecutionStatusSchema,
});

export const CoreExecutionErrorSchema = inherentOperationErrorSchema([
  'core.execution.unavailable',
]);
export const CoreExecutionStatusEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreExecutionErrorSchema.nullable(),
});

export type CoreExecutionFamily = (typeof CORE_EXECUTION_FAMILIES)[number];
export type CoreExecutionFamilyStatus = z.output<
  typeof CoreExecutionFamilyStatusSchema
>;
export type CoreExecutionItem = z.output<typeof CoreExecutionItemSchema>;
export type CoreExecutionGroup = z.output<typeof CoreExecutionGroupSchema>;
export type CoreExecutionChatTurns = z.output<
  typeof CoreExecutionChatTurnsSchema
>;
export type CoreExecutionStatus = z.output<typeof CoreExecutionStatusSchema>;
export type CoreExecutionStatusGetResult = z.output<
  typeof CoreExecutionStatusGetResultSchema
>;
export type CoreExecutionStatusEventsItem = z.output<
  typeof CoreExecutionStatusEventsItemSchema
>;

export const CORE_EXECUTION_QUERIES = defineCanopyQueryRegistry('core', {
  'core.execution.status.get': defineCanopyQuery({
    plane: 'core',
    domain: 'execution',
    version: 2,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_EXECUTION_GRANTS.read],
    params: CoreExecutionStatusGetParamsSchema,
    result: CoreExecutionStatusGetResultSchema,
    error: CoreExecutionErrorSchema,
  }),
});

export const CORE_EXECUTION_STREAMS = defineCanopyStreamRegistry('core', {
  'core.execution.status.events': defineCanopyStream({
    plane: 'core',
    domain: 'execution',
    version: 2,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_EXECUTION_GRANTS.read],
    params: CoreExecutionStatusEventsParamsSchema,
    openResult: CoreExecutionStatusEventsOpenResultSchema,
    item: CoreExecutionStatusEventsItemSchema,
    end: CoreExecutionStatusEventsEndSchema,
    error: CoreExecutionErrorSchema,
  }),
});
