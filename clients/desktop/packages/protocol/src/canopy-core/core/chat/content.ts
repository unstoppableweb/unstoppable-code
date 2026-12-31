import { z } from 'zod';

import {
  CanopyWorkspaceScopeSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import { TranscriptTargetSchema, containsHostPath } from './transcript';

const ordinal = z.number().int().nonnegative();
const safeId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const scope = CanopyWorkspaceScopeSchema.safeExtend({
  workspaceId: safeId,
  worktreeId: safeId,
  chatId: safeId,
});

export const TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES = 768 * 1024;
export const TRANSCRIPT_READ_WRAPPER_BYTES = 1024 * 1024;
export const TRANSCRIPT_BLOCK_PAGE_LIMIT = 512;
export const TRANSCRIPT_BLOCK_PREVIEW_CHARS = 4_000;

export const TranscriptContentFieldSchema = z.enum([
  'output',
  'input',
  'text',
  'partialText',
  'finalText',
]);
export type TranscriptContentField = z.infer<
  typeof TranscriptContentFieldSchema
>;

export const TranscriptFieldSourceSchema = z.enum(['stored', 'logical']);
export type TranscriptFieldSource = z.infer<typeof TranscriptFieldSourceSchema>;

export const CHAT_TURN_RECORD_MAX_IDS = 512;
export const CHAT_TURN_RECORD_MAX_NEWEST = 16;

export const CoreChatTurnRecordSelectorSchema = z.union([
  z.strictObject({
    messageIds: z
      .array(z.string().min(1).max(512))
      .min(1)
      .max(CHAT_TURN_RECORD_MAX_IDS),
  }),
  z.strictObject({
    newest: z.number().int().min(1).max(CHAT_TURN_RECORD_MAX_NEWEST),
  }),
]);
export type CoreChatTurnRecordSelector = z.output<
  typeof CoreChatTurnRecordSelectorSchema
>;

function checkRowRead(
  params: {
    scope: { worktreeId?: string; chatId?: string };
    archivedContainerId?: string;
    standaloneHistory?: true;
    target?: { chatId: string };
  },
  context: z.RefinementCtx,
): void {
  if (
    params.target !== undefined &&
    params.target.chatId !== params.scope.chatId
  )
    context.addIssue({
      code: 'custom',
      path: ['target', 'chatId'],
      message: 'The read target must belong to the scope chat.',
    });
  if (params.standaloneHistory && params.archivedContainerId !== undefined)
    context.addIssue({
      code: 'custom',
      path: ['archivedContainerId'],
      message: 'Standalone history cannot use an archived container.',
    });
  if (
    params.archivedContainerId !== undefined &&
    params.archivedContainerId !== params.scope.worktreeId
  )
    context.addIssue({
      code: 'custom',
      path: ['archivedContainerId'],
      message: 'Archived container must match the worktree scope.',
    });
}

export const CoreChatContentReadParamsSchema = z
  .strictObject({
    scope,
    archivedContainerId: safeId.optional(),
    standaloneHistory: z.literal(true).optional(),
    target: TranscriptTargetSchema.optional(),
    messageId: z.string().min(1).max(512),
    blockOrdinal: ordinal,
    field: TranscriptContentFieldSchema,
    fieldSource: TranscriptFieldSourceSchema.optional(),
    offset: ordinal,
    limit: ordinal.min(4).max(65_536),
    turnRecords: CoreChatTurnRecordSelectorSchema.optional(),
  })
  .superRefine(checkRowRead);
export type CoreChatContentReadParams = z.output<
  typeof CoreChatContentReadParamsSchema
>;

export const CoreChatContentReadResultSchema = z.object({
  text: z.string(),
  nextOffset: ordinal.optional(),
  byteLength: ordinal,
  runTruncated: z.literal(true).optional(),
});
export type CoreChatContentReadResult = z.output<
  typeof CoreChatContentReadResultSchema
>;

export const CoreChatContentReadErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.content.read.invalidState',
      'core.chat.content.read.notFound',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatTranscriptBlocksPageParamsSchema = z
  .strictObject({
    scope,
    archivedContainerId: safeId.optional(),
    standaloneHistory: z.literal(true).optional(),
    target: TranscriptTargetSchema.optional(),
    messageId: z.string().min(1).max(512),
    firstBlockOrdinal: ordinal.optional(),
    cursor: z.string().min(1).max(2048).optional(),
    limit: ordinal.min(1).max(TRANSCRIPT_BLOCK_PAGE_LIMIT),
    projection: z.literal('bounded-v1').optional(),
  })
  .superRefine(checkRowRead)
  .refine(
    (params) =>
      params.cursor === undefined || params.firstBlockOrdinal === undefined,
    'A cursor already names the first block ordinal.',
  );
export type CoreChatTranscriptBlocksPageParams = z.output<
  typeof CoreChatTranscriptBlocksPageParamsSchema
>;

export const CoreChatTranscriptRawBlocksPageResultSchema = z
  .object({
    messageId: z.string(),
    firstBlockOrdinal: ordinal,
    blocks: z.array(z.unknown()),
    blockCount: ordinal,
    nextBlockOrdinal: ordinal.optional(),
    cursor: z.string().min(1).max(2048).optional(),
    transcriptRevision: ordinal,
    runTruncated: z.literal(true).optional(),
  })
  .refine(
    (result) => !containsHostPath(result.blocks),
    'Host-local paths are not portable.',
  );
export type CoreChatTranscriptRawBlocksPageResult = z.output<
  typeof CoreChatTranscriptRawBlocksPageResultSchema
>;

export const TRANSCRIPT_BOUNDED_BLOCK_TYPES = [
  'text',
  'thinking',
  'tool_use',
  'tool_result',
  'compaction_info',
] as const;

const BoundedBlockSchema = z
  .looseObject({ type: z.enum(TRANSCRIPT_BOUNDED_BLOCK_TYPES) })
  .refine(
    (block) =>
      !Object.keys(block).some((key) => key.endsWith('Ref')) &&
      !containsHostPath(block),
    'A bounded block carries no body reference or host path.',
  );

export const TranscriptBoundedBlockEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('block'),
    ordinal,
    block: BoundedBlockSchema,
  }),
  z
    .strictObject({
      kind: z.literal('preview'),
      ordinal,
      block: BoundedBlockSchema,
      omittedFields: z.array(TranscriptContentFieldSchema).min(1).max(5),
    })
    .refine(
      (entry) =>
        new Set(entry.omittedFields).size === entry.omittedFields.length &&
        entry.omittedFields.every(
          (field) => typeof entry.block[field] === 'string',
        ),
      'Omitted fields are distinct fields of the previewed block.',
    ),
  z.strictObject({
    kind: z.literal('notice'),
    ordinal,
    reason: z.enum(['unsupported', 'tooLarge']),
    blockType: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
  }),
]);
export type TranscriptBoundedBlockEntry = z.output<
  typeof TranscriptBoundedBlockEntrySchema
>;

function checkBoundedPage(
  page: {
    firstBlockOrdinal: number;
    entries: readonly { ordinal: number }[];
    blockCount: number;
    nextBlockOrdinal?: number;
    cursor?: string;
  },
  context: z.RefinementCtx,
): void {
  const end = page.firstBlockOrdinal + page.entries.length;
  const more = end < page.blockCount;
  if (
    page.entries.some(
      (entry, index) => entry.ordinal !== page.firstBlockOrdinal + index,
    )
  )
    context.addIssue({
      code: 'custom',
      path: ['entries'],
      message: 'Entries must name consecutive ordinals.',
    });
  if (end > page.blockCount)
    context.addIssue({
      code: 'custom',
      path: ['entries'],
      message: 'Entries must end within the row.',
    });
  if (more && page.entries.length === 0)
    context.addIssue({
      code: 'custom',
      path: ['entries'],
      message: 'Only a page at the row end may be empty.',
    });
  if (
    (page.cursor !== undefined) !== more ||
    (page.nextBlockOrdinal !== undefined) !== more ||
    (more && page.nextBlockOrdinal !== end)
  )
    context.addIssue({
      code: 'custom',
      path: ['cursor'],
      message: 'A page continues exactly where its entries end.',
    });
  if (
    new TextEncoder().encode(JSON.stringify(page)).byteLength >
    TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES
  )
    context.addIssue({
      code: 'custom',
      message: 'A bounded page must fit its byte budget.',
    });
}

export const CoreChatTranscriptBoundedBlocksPageResultSchema = z
  .strictObject({
    projection: z.literal('bounded-v1'),
    messageId: z.string().min(1).max(512),
    firstBlockOrdinal: ordinal,
    entries: z
      .array(TranscriptBoundedBlockEntrySchema)
      .max(TRANSCRIPT_BLOCK_PAGE_LIMIT),
    blockCount: ordinal,
    nextBlockOrdinal: ordinal.optional(),
    cursor: z.string().min(1).max(2048).optional(),
    transcriptRevision: ordinal,
    runTruncated: z.literal(true).optional(),
  })
  .superRefine(checkBoundedPage);
export type CoreChatTranscriptBoundedBlocksPageResult = z.output<
  typeof CoreChatTranscriptBoundedBlocksPageResultSchema
>;

export const CoreChatTranscriptBlocksPageResultSchema = z.union([
  CoreChatTranscriptRawBlocksPageResultSchema,
  CoreChatTranscriptBoundedBlocksPageResultSchema,
]);
export type CoreChatTranscriptBlocksPageResult = z.output<
  typeof CoreChatTranscriptBlocksPageResultSchema
>;

export const CoreChatTranscriptBlocksPageErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.chat.transcript.blocks.page.invalidState',
        'core.chat.transcript.blocks.page.notFound',
        'core.chat.transcript.blocks.page.staleCursor',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });
