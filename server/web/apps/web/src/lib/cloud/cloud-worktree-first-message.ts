// ---------------------------------------------------------------------------
// New Task's first message, held by the server (REG-3094). Server-only:
// its stored shape, the create body's parse and the DTO. The status changes
// and the post live in `cloud-worktree-first-message-delivery.ts`.
//
// A repository worktree's create may carry the message New Task was sent
// with. It is stored on the worktree row (`cloud_worktrees.first_message`)
// as `held`, and posted into the reserved first chat once that chat exists
// on a READY worktree, as its owner, through the normal send path (credits,
// model policy, file references and naming all apply). The browser keeps no
// copy: a reload reads it back from the worktree DTO.
//
// - The text is cleared once `sent`, and the whole value on purge.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CoreCloudRecordSchema } from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';
import {
  CloudChatFileReferenceError,
  parseWorkspaceFileReferences,
} from './cloud-chat-file-references';
import {
  CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES,
  type CloudWorktreeFirstMessageDto,
  type CloudWorktreeFirstMessageStatus,
} from './cloud-worktree-contracts';
import type { CloudWorktreeFirstMessageOrigin } from './cloud-worktree-server-create';

/** A workspace file the message mentions, as the messages POST takes it. */
export interface WorkspaceFileReference {
  readonly kind: 'workspace-file';
  readonly workspaceFileId: string;
}

/** The first message as a create request carries it. */
export interface CloudWorktreeFirstMessageInput {
  readonly text: string;
  /** The turn's idempotency key: every attempt posts under it. */
  readonly clientRequestId: string;
  readonly fileReferences?: readonly WorkspaceFileReference[];
  /** Server-trusted creator, attached after parsing the HTTP-like body. */
  readonly origin?: CloudWorktreeFirstMessageOrigin;
}

/** `cloud_worktrees.first_message` as stored. */
export interface CloudWorktreeFirstMessage {
  /** Null once sent. */
  readonly text: string | null;
  readonly clientRequestId: string;
  readonly fileReferences?: readonly WorkspaceFileReference[];
  readonly origin?: CloudWorktreeFirstMessageOrigin;
  readonly status: CloudWorktreeFirstMessageStatus;
  /** The only Core session this message may be posted to. */
  readonly coreAgentSessionId?: string;
  readonly acceptedMessageId?: string;
  readonly error?: { readonly code: string; readonly message: string };
  /** Posts started so far. */
  readonly attempts: number;
}

const inputSchema = z.strictObject({
  text: z
    .string()
    .refine((value) => value.trim().length > 0)
    // No longer than `core.worktree.list` can carry: one oversized first
    // message would fail the whole listing (CAN-6114).
    .refine(
      (value) => CoreCloudRecordSchema.safeParse({ text: value }).success,
    ),
  clientRequestId: z.string().refine((value) => isUuid(value)),
  fileReferences: z.unknown().optional(),
});

const fileReferenceSchema = z.strictObject({
  kind: z.literal('workspace-file'),
  workspaceFileId: z.string(),
});

const originSchema = z.strictObject({
  kind: z.literal('external_agent'),
  connectionExternalId: z.string().min(1),
  userId: z.number().int().positive(),
  clientName: z.string(),
  clientVerified: z.boolean(),
  requestId: z.string(),
});

const storedSchema = z.strictObject({
  text: z.string().nullable(),
  clientRequestId: z.string(),
  fileReferences: z.array(fileReferenceSchema).optional(),
  origin: originSchema.optional(),
  status: z.enum(CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES),
  coreAgentSessionId: z.string().min(1).optional(),
  acceptedMessageId: z.string().optional(),
  error: z.strictObject({ code: z.string(), message: z.string() }).optional(),
  attempts: z.number().int().nonnegative(),
});

/**
 * The first message of a create body, validated as the messages POST
 * validates a send: non-blank text, a UUID request id and at most 20
 * workspace file references. Attachments are refused (an unknown field).
 * Ids are lower-cased and references deduplicated, so equivalent inputs
 * persist and hash identically. Null when the input is not acceptable.
 */
export function parseCloudWorktreeFirstMessageInput(
  value: unknown,
): CloudWorktreeFirstMessageInput | null {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) return null;
  let references: ReturnType<typeof parseWorkspaceFileReferences>;
  try {
    references = parseWorkspaceFileReferences(parsed.data.fileReferences);
  } catch (error) {
    if (error instanceof CloudChatFileReferenceError) return null;
    throw error;
  }
  const fileReferences = (references ?? []).flatMap(
    (item): WorkspaceFileReference[] =>
      item.kind === 'workspace-file'
        ? [
            {
              kind: 'workspace-file',
              workspaceFileId: item.workspaceFile.fileId.toLowerCase(),
            },
          ]
        : [],
  );
  return {
    text: parsed.data.text,
    clientRequestId: parsed.data.clientRequestId.toLowerCase(),
    ...(fileReferences.length === 0 ? {} : { fileReferences }),
  };
}

/** The digest of the message's intent, which the create request hash covers. */
export function cloudWorktreeFirstMessageDigest(
  input: CloudWorktreeFirstMessageInput,
): string {
  return createHash('sha256')
    .update(
      stableStringify({
        text: input.text,
        clientRequestId: input.clientRequestId,
        ...(input.fileReferences === undefined
          ? {}
          : { fileReferences: input.fileReferences }),
        ...(input.origin === undefined
          ? {}
          : {
              origin: {
                kind: input.origin.kind,
                connectionExternalId: input.origin.connectionExternalId,
                userId: input.origin.userId,
                clientName: input.origin.clientName,
                clientVerified: input.origin.clientVerified,
                requestId: input.origin.requestId,
              },
            }),
      }),
      'utf8',
    )
    .digest('hex');
}

/** The stored value, or null when absent or unreadable. */
export function readCloudWorktreeFirstMessage(
  value: unknown,
): CloudWorktreeFirstMessage | null {
  const parsed = storedSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function cloudWorktreeFirstMessageJson(
  message: CloudWorktreeFirstMessage,
): Prisma.InputJsonObject {
  const {
    fileReferences,
    origin,
    coreAgentSessionId,
    acceptedMessageId,
    error,
  } = message;
  return {
    text: message.text,
    clientRequestId: message.clientRequestId,
    ...(fileReferences === undefined
      ? {}
      : {
          fileReferences: fileReferences.map((reference) => ({
            kind: reference.kind,
            workspaceFileId: reference.workspaceFileId,
          })),
        }),
    ...(origin === undefined
      ? {}
      : {
          origin: {
            kind: origin.kind,
            connectionExternalId: origin.connectionExternalId,
            userId: origin.userId,
            clientName: origin.clientName,
            clientVerified: origin.clientVerified,
            requestId: origin.requestId,
          },
        }),
    ...(coreAgentSessionId === undefined ? {} : { coreAgentSessionId }),
    status: message.status,
    ...(acceptedMessageId === undefined ? {} : { acceptedMessageId }),
    ...(error === undefined
      ? {}
      : { error: { code: error.code, message: error.message } }),
    attempts: message.attempts,
  };
}

/** A create's message as the claim writes it: held, never posted. */
export function heldCloudWorktreeFirstMessage(
  input: CloudWorktreeFirstMessageInput,
): Prisma.InputJsonObject {
  return cloudWorktreeFirstMessageJson({
    ...input,
    status: 'held',
    attempts: 0,
  });
}

/** Whether the message still waits to be posted. */
export function cloudWorktreeFirstMessagePending(value: unknown): boolean {
  const status = readCloudWorktreeFirstMessage(value)?.status;
  return status === 'held' || status === 'sending';
}

/** What the worktree DTO shows of it; null when the create carried none. */
export function cloudWorktreeFirstMessageDto(
  value: unknown,
  rootChatExternalId: string,
): CloudWorktreeFirstMessageDto | null {
  const message = readCloudWorktreeFirstMessage(value);
  if (message === null) return null;
  return {
    chatId: rootChatExternalId,
    text: message.text,
    status: message.status,
    error: message.error ?? null,
    ...(message.acceptedMessageId === undefined
      ? {}
      : { messageId: message.acceptedMessageId }),
  };
}
