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

export interface WorkspaceFileReference {
  readonly kind: 'workspace-file';
  readonly workspaceFileId: string;
}

export interface CloudWorktreeFirstMessageInput {
  readonly text: string;
  readonly clientRequestId: string;
  readonly fileReferences?: readonly WorkspaceFileReference[];
  readonly origin?: CloudWorktreeFirstMessageOrigin;
}

export interface CloudWorktreeFirstMessage {
  readonly text: string | null;
  readonly clientRequestId: string;
  readonly fileReferences?: readonly WorkspaceFileReference[];
  readonly origin?: CloudWorktreeFirstMessageOrigin;
  readonly status: CloudWorktreeFirstMessageStatus;
  readonly coreAgentSessionId?: string;
  readonly acceptedMessageId?: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly attempts: number;
}

const inputSchema = z.strictObject({
  text: z
    .string()
    .refine((value) => value.trim().length > 0)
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

export function heldCloudWorktreeFirstMessage(
  input: CloudWorktreeFirstMessageInput,
): Prisma.InputJsonObject {
  return cloudWorktreeFirstMessageJson({
    ...input,
    status: 'held',
    attempts: 0,
  });
}

export function cloudWorktreeFirstMessagePending(value: unknown): boolean {
  const status = readCloudWorktreeFirstMessage(value)?.status;
  return status === 'held' || status === 'sending';
}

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
