import { z } from 'zod';

import {
  TRANSCRIPT_BLOCK_PAGE_LIMIT,
  TranscriptContentFieldSchema,
  TranscriptFieldSourceSchema,
} from '../../canopy-core/core/chat/content';
import {
  TranscriptDelegationTargetSchema,
  TranscriptTargetSchema,
} from '../../canopy-core/core/chat/transcript';

export const REMOTE_CONTROL_CAPABILITY_TRANSCRIPT_READS =
  'transcript_reads_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_TRANSCRIPT_READS_V2 =
  'transcript_reads_v2' as const;

export const REMOTE_CONTROL_TRANSCRIPT_READ_SETTLE_MS = 300_000;

const localId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

export const RemoteControlTranscriptSourceSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('worktree'),
      workspaceId: localId,
      worktreeId: localId,
      chatId: localId,
      archivedContainerId: localId.optional(),
    }),
    z.strictObject({
      kind: z.literal('standalone'),
      projectLocalId: localId,
      chatId: localId,
    }),
  ],
);
export type RemoteControlTranscriptSource = z.infer<
  typeof RemoteControlTranscriptSourceSchema
>;

const targetsSourceChat = (payload: {
  source: { chatId: string };
  target: { chatId: string };
}): boolean => payload.target.chatId === payload.source.chatId;

export const RemoteControlChatTranscriptPagePayloadSchema = z
  .strictObject({
    source: RemoteControlTranscriptSourceSchema,
    target: TranscriptDelegationTargetSchema,
    cursor: z.string().min(1).max(2048).optional(),
  })
  .refine(targetsSourceChat, 'The read target must belong to the source chat.');
export type RemoteControlChatTranscriptPagePayload = z.infer<
  typeof RemoteControlChatTranscriptPagePayloadSchema
>;

const contentRead = {
  source: RemoteControlTranscriptSourceSchema,
  messageId: z.string().min(1).max(512),
  blockOrdinal: z.number().int().nonnegative(),
  field: TranscriptContentFieldSchema,
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(4).max(65_536),
};

export const RemoteControlChatContentReadPayloadSchema = z
  .strictObject({ ...contentRead, target: TranscriptDelegationTargetSchema })
  .refine(targetsSourceChat, 'The read target must belong to the source chat.');

export const RemoteControlChatContentReadV2PayloadSchema = z
  .strictObject({
    ...contentRead,
    target: TranscriptTargetSchema,
    fieldSource: TranscriptFieldSourceSchema.optional(),
  })
  .refine(targetsSourceChat, 'The read target must belong to the source chat.');
export type RemoteControlChatContentReadPayload = z.infer<
  typeof RemoteControlChatContentReadV2PayloadSchema
>;

export const RemoteControlChatTranscriptBlocksPagePayloadSchema = z
  .strictObject({
    source: RemoteControlTranscriptSourceSchema,
    target: TranscriptDelegationTargetSchema,
    messageId: z.string().min(1).max(512),
    firstBlockOrdinal: z.number().int().nonnegative().optional(),
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.number().int().min(1).max(TRANSCRIPT_BLOCK_PAGE_LIMIT),
  })
  .refine(targetsSourceChat, 'The read target must belong to the source chat.')
  .refine(
    (payload) =>
      payload.cursor === undefined || payload.firstBlockOrdinal === undefined,
    'A cursor already names the first block ordinal.',
  );
export type RemoteControlChatTranscriptBlocksPagePayload = z.infer<
  typeof RemoteControlChatTranscriptBlocksPagePayloadSchema
>;

export type RemoteControlTranscriptReadFailure =
  | 'stale'
  | 'unavailable'
  | 'failed';

export const RemoteControlTranscriptReadReplySchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({ ok: z.literal(true), value: z.unknown() }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.enum(['stale', 'unavailable', 'failed']),
    }),
  ],
);
export type RemoteControlTranscriptReadReply = z.infer<
  typeof RemoteControlTranscriptReadReplySchema
>;

export function transcriptReadFailure(
  error: unknown,
): RemoteControlTranscriptReadFailure {
  if (typeof error !== 'object' || error === null) return 'failed';
  const code = 'code' in error ? error.code : undefined;
  const kind = 'kind' in error ? error.kind : undefined;
  if (
    code === 'core.chat.transcript.page.staleCursor' ||
    code === 'core.chat.transcript.blocks.page.staleCursor'
  )
    return 'stale';
  if (
    kind === 'unavailable' ||
    kind === 'capability_unavailable' ||
    code === 'unavailable'
  )
    return 'unavailable';
  return 'failed';
}
