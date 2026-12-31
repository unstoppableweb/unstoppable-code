import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { BotIdSchema } from '../bots/record';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { MEMORY_GRANTS } from './operations';

const ID = z.string().min(1).max(512);
const TAG = z.string().min(1).max(128);
const FILE_KEY = z.string().min(1).max(512);
const TIMESTAMP = z.string().min(1).max(64);

/**
 * Whose memory: the user's own, one named workspace, or one Bot.
 * Bot scope is desktop-only (BOTS-25); the web core refuses it.
 */
export const ExplorerMemoryTargetSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('user') }),
  z.strictObject({ scope: z.literal('workspace'), workspaceId: ID }),
  z.strictObject({ scope: z.literal('bot'), botId: BotIdSchema }),
]);
export type ExplorerMemoryTarget = z.output<typeof ExplorerMemoryTargetSchema>;

export interface MemoryItem {
  id: string;
  kind: 'heading' | 'list-item' | 'paragraph' | 'code' | 'block';
  text: string;
  level?: number;
  children: MemoryItem[];
}

export const MemoryItemSchema: z.ZodType<MemoryItem> = z.lazy(() =>
  z.strictObject({
    id: z.string().min(1).max(128),
    kind: z.enum(['heading', 'list-item', 'paragraph', 'code', 'block']),
    text: z.string(),
    level: z.number().int().min(1).max(6).optional(),
    children: z.array(MemoryItemSchema),
  }),
);

export const MemoryDocumentSchema = z.strictObject({
  fileKey: FILE_KEY,
  revision: TAG,
  items: z.array(MemoryItemSchema),
  markdown: z.string().optional(),
});
export type MemoryDocument = z.output<typeof MemoryDocumentSchema>;

export const MemoryFileSummarySchema = z.strictObject({
  fileKey: FILE_KEY,
  kind: z.enum(['index', 'topic', 'inbox']),
  modifiedAt: TIMESTAMP,
  sizeBytes: z.number().int().nonnegative(),
  title: z.string().optional(),
  excerpt: z.string().optional(),
  source: z
    .strictObject({ provider: z.string(), chatId: z.string() })
    .optional(),
  deviceLabel: z.string().optional(),
  /**
   * Revision 2: how often agents used the file since usage tracking began.
   * Absent while tracking is unknown for the scope (advisory).
   */
  usageCount: z.number().int().nonnegative().optional(),
});
export type MemoryFileSummary = z.output<typeof MemoryFileSummarySchema>;

/**
 * Revision 2 of `core.memory.document.list` (CAN-9910 PR1, protocol rule 5):
 * each file's advisory `usageCount`. A caller asks with `revision` only when
 * the runtime advertises it; any other caller gets revision 1 output.
 */
export const CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION = 2;

/**
 * `details.reason` of core-daemon's `capability_unavailable` refusal for a
 * user or project scope whose replica routing is not settled (CAN-9910 PR1):
 * the answer, never a reason to read or write the scope in process.
 */
export const MEMORY_ROUTING_UNSETTLED_REASON = 'memory_routing_unsettled';

const explorerScope = {
  target: ExplorerMemoryTargetSchema,
  // Desktop Bot requests bind to the acknowledged Labs generation. The
  // daemon confirms it with the owner, never trusting the field by itself.
  botGateGeneration: z.uuid().optional(),
};

export const MemoryDocumentListParamsSchema = z.strictObject({
  ...explorerScope,
  revision: z.literal(CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemoryDocumentListResultSchema = z.strictObject({
  files: z.array(MemoryFileSummarySchema),
});

export const MemoryDocumentReadParamsSchema = z.strictObject({
  ...explorerScope,
  fileKey: FILE_KEY,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemoryDocumentReadResultSchema = MemoryDocumentSchema;

export const MemoryDocumentWriteParamsSchema = z.strictObject({
  ...explorerScope,
  fileKey: FILE_KEY,
  revision: TAG,
  body: z.string(),
  title: z.string().optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const MemoryDocumentWriteResultSchema = MemoryDocumentSchema;

export const MemoryDocumentDeleteParamsSchema = z.strictObject({
  ...explorerScope,
  fileKey: FILE_KEY,
  revision: TAG,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const MemoryDocumentDeleteResultSchema = z.strictObject({});

export const MemoryItemUpdateParamsSchema = z.strictObject({
  ...explorerScope,
  fileKey: FILE_KEY,
  itemId: z.string().min(1).max(128),
  revision: TAG,
  text: z.string().min(1),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const MemoryItemUpdateResultSchema = MemoryDocumentSchema;

export const MemoryItemDeleteParamsSchema = z.strictObject({
  ...explorerScope,
  fileKey: FILE_KEY,
  itemId: z.string().min(1).max(128),
  revision: TAG,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const MemoryItemDeleteResultSchema = MemoryDocumentSchema;

const BASE = {
  plane: 'core',
  domain: 'memory',
  version: 1,
  placement: 'core-only',
} as const;

const POLICY_CODES = [
  'core.memory.disabled',
  'core.memory.policyUnavailable',
  'core.memory.scopeUnavailable',
] as const;

const WRITE_CODES = [
  ...POLICY_CODES,
  'core.memory.scopeReadOnly',
  'core.memory.workspace.notFound',
  'core.memory.revisionConflict',
  'core.memory.entry.notFound',
] as const;

// Desktop only, for the memory Explorer. On macOS and Linux the daemon serves
// these for Electron main's windows (CAN-9910 M1a); the web core refuses them.
export const CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.memory.document.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: MemoryDocumentListParamsSchema,
      result: MemoryDocumentListResultSchema,
      error: inherentOperationErrorSchema([
        ...POLICY_CODES,
        'core.memory.workspace.notFound',
        'core.memory.entry.notFound',
        'core.memory.tooManyFiles',
      ]),
    }),
    'core.memory.document.read': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: MemoryDocumentReadParamsSchema,
      result: MemoryDocumentReadResultSchema,
      error: inherentOperationErrorSchema([
        ...POLICY_CODES,
        'core.memory.workspace.notFound',
        'core.memory.entry.notFound',
      ]),
    }),
  },
);

export const CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.memory.document.write': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryDocumentWriteParamsSchema,
      result: MemoryDocumentWriteResultSchema,
      error: keyedOperationErrorSchema(WRITE_CODES),
    }),
    'core.memory.document.delete': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryDocumentDeleteParamsSchema,
      result: MemoryDocumentDeleteResultSchema,
      error: keyedOperationErrorSchema([
        ...WRITE_CODES,
        'core.memory.deleteNotAllowed',
      ]),
    }),
    'core.memory.item.update': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryItemUpdateParamsSchema,
      result: MemoryItemUpdateResultSchema,
      error: keyedOperationErrorSchema(WRITE_CODES),
    }),
    'core.memory.item.delete': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryItemDeleteParamsSchema,
      result: MemoryItemDeleteResultSchema,
      error: keyedOperationErrorSchema(WRITE_CODES),
    }),
  });
