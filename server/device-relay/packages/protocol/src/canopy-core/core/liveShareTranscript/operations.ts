import { z } from 'zod';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  LiveShareViewerIdentitySchema,
} from '../liveShareHost/operations';
import { inherentOperationErrorSchema } from '../shared';

/**
 * A live-share viewer's view of the shared entry's chats (CAN-10120, D6):
 * what the owner's UI shows, thinking, tool inputs and outputs and paths
 * included, with recorded agent secrets and secret-shaped text redacted.
 * Hidden messages, hidden send context, tab internals and queued input never
 * appear. Approval prompts appear as a read-only summary.
 *
 * Every call names the relay attestation and is admitted again against the
 * host's grant list (`core.liveShareHost.viewer.admit`). Chats are those of
 * the admitted entry only, including chats created after the invite (D1).
 *
 * Present host: Electron main's in-process core, under a time-boxed
 * main-op ratchet exception, because chat storage is still Electron main's
 * namespace and core-daemon composes no chat host until the agent-host flip.
 * The handlers are the portable core-runtime module that moves with it.
 */

export const LIVE_SHARE_TRANSCRIPT_GRANTS = {
  transport: 'core.liveShareTranscript.transport',
} as const;

const entityId = z.string().min(1).max(256);
const isoInstant = z.iso.datetime({ offset: true });

/** A transcript message as a viewer receives it: exactly these fields. */
export const LiveShareTranscriptMessageSchema = z.strictObject({
  id: entityId,
  role: z.enum(['user', 'assistant', 'system']),
  blocks: z.array(z.unknown()),
  timestamp: z.number(),
});
export type LiveShareTranscriptMessage = z.output<
  typeof LiveShareTranscriptMessageSchema
>;

export const LIVE_SHARE_CHAT_STATES = [
  'idle',
  'running',
  'awaiting_user',
  'failed',
] as const;

export const LiveShareChatSummarySchema = z.strictObject({
  chatId: entityId,
  title: z.string().max(512),
  state: z.enum(LIVE_SHARE_CHAT_STATES),
  createdAt: z.string().max(64),
});
export type LiveShareChatSummary = z.output<typeof LiveShareChatSummarySchema>;

/** A pending approval, as the read-only line a viewer sees. */
export const LiveSharePendingApprovalSchema = z.strictObject({
  requestId: entityId,
  chatId: entityId,
  /** The tool's display name, such as Bash. */
  toolName: z.string().max(256),
  /** One redacted line: the command or path awaiting approval. */
  summary: z.string().max(1024),
});
export type LiveSharePendingApproval = z.output<
  typeof LiveSharePendingApprovalSchema
>;

export const LiveShareTranscriptChangeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chats.replaced'),
    chats: z.array(LiveShareChatSummarySchema),
  }),
  z.strictObject({
    type: z.literal('message.upserted'),
    chatId: entityId,
    message: LiveShareTranscriptMessageSchema,
  }),
  z.strictObject({
    type: z.literal('message.removed'),
    chatId: entityId,
    messageId: entityId,
  }),
  z.strictObject({
    type: z.literal('messages.replaced'),
    chatId: entityId,
    messages: z.array(LiveShareTranscriptMessageSchema),
    removedMessageIds: z.array(entityId),
  }),
  z.strictObject({
    type: z.literal('approvals.replaced'),
    approvals: z.array(LiveSharePendingApprovalSchema),
  }),
]);
export type LiveShareTranscriptChange = z.output<
  typeof LiveShareTranscriptChangeSchema
>;

export const LiveShareTranscriptPageResultSchema = z.strictObject({
  messages: z.array(LiveShareTranscriptMessageSchema),
  /** Ordinal to ask for the next older page; absent at the start. */
  before: z.number().int().min(0).optional(),
  totalMessages: z.number().int().min(0),
  transcriptRevision: z.number().int().min(0),
});
export type LiveShareTranscriptPageResult = z.output<
  typeof LiveShareTranscriptPageResultSchema
>;

const viewer = LiveShareViewerIdentitySchema;

const errors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
  'core.liveShareTranscript.chatNotFound',
]);

export const CORE_LIVE_SHARE_TRANSCRIPT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.liveShareTranscript.chats.list': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareTranscript',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareTranscript.transport'],
      params: z.strictObject({ viewer }),
      result: z.strictObject({
        chats: z.array(LiveShareChatSummarySchema),
        approvals: z.array(LiveSharePendingApprovalSchema),
      }),
      error: errors,
    }),
    'core.liveShareTranscript.page': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareTranscript',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareTranscript.transport'],
      params: z.strictObject({
        viewer,
        chatId: entityId,
        before: z.number().int().min(0).optional(),
      }),
      result: LiveShareTranscriptPageResultSchema,
      error: errors,
    }),
  });

export const CORE_LIVE_SHARE_TRANSCRIPT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.liveShareTranscript.events': defineCanopyStream({
      plane: 'core',
      domain: 'liveShareTranscript',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareTranscript.transport'],
      params: z.strictObject({
        viewer,
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: z.strictObject({
        occurredAt: isoInstant,
        changes: z.array(LiveShareTranscriptChangeSchema).min(1),
      }),
      end: CanopyStreamEndSchema.extend({ error: errors.nullable() }),
      error: errors,
    }),
  });
