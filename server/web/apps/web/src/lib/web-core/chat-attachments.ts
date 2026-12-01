// `core.chat.attachment.upload` (CAN-5988): one attachment's bytes, as
// base64, into an owned cloud chat. The same service as the REST upload route
// stores it, under the same per-user upload slots; the reference it returns is
// what `core.chat.message.send` takes in `attachments`.

import 'server-only';
import { createHash } from 'node:crypto';
import {
  CORE_CHAT_ATTACHMENT_DEFINITIONS,
  type CoreChatAttachmentUploadParams,
  type CoreChatAttachmentUploadResult,
} from '@canopy/protocol/canopy-core';
import { CLOUD_ATTACHMENT_MAX_BYTES } from '@canopy/protocol/cloud-attachments';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudChatAttachmentError,
  uploadCloudChatAttachmentBytes,
} from '@/lib/cloud/cloud-chat-attachments';
import { chatInScope } from '@/lib/web-core/chat';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { withIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  type WebCoreError,
} from '@/lib/web-core/operations';

const UPLOAD = CORE_CHAT_ATTACHMENT_DEFINITIONS['core.chat.attachment.upload'];

/** The decoded bytes, or a refusal naming the field that is wrong. */
function decoded(params: CoreChatAttachmentUploadParams): Uint8Array {
  // Node's decoder skips characters outside the alphabet, so only data that
  // re-encodes to itself is canonical base64. Linear, unlike a regex over
  // megabytes.
  const buffer = Buffer.from(params.data, 'base64');
  if (buffer.toString('base64') !== params.data)
    throw refuse('invalid_argument', 'The attachment data is not base64.', {
      details: { field: 'data' },
    });
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > CLOUD_ATTACHMENT_MAX_BYTES)
    throw refuse('resource_exhausted', 'The attachment is too large.', {
      code: 'core.chat.attachment.tooLarge',
      details: { field: 'data', maxBytes: CLOUD_ATTACHMENT_MAX_BYTES },
    });
  if (bytes.byteLength !== params.size)
    throw refuse(
      'invalid_argument',
      "The attachment data doesn't match its size.",
      { details: { field: 'size' } },
    );
  if (createHash('sha256').update(bytes).digest('hex') !== params.contentSha256)
    throw refuse(
      'invalid_argument',
      "The attachment data doesn't match its digest.",
      {
        code: 'core.chat.attachment.digestMismatch',
        details: { field: 'contentSha256' },
      },
    );
  return bytes;
}

/** The upload service's refusal, as the same refusal on the wire. */
function uploadRefusal(error: CloudChatAttachmentError): WebCoreError {
  if (error.status === 429)
    return refuse('resource_exhausted', error.message, {
      code: 'core.chat.attachment.busy',
      retry: {
        kind: 'same_idempotency_key',
        delayMs: (error.retryAfterSeconds ?? 1) * 1000,
      },
    });
  if (error.status === 415)
    return refuse('invalid_argument', error.message, {
      code: 'core.chat.attachment.unsupportedType',
      details: { field: 'mediaType' },
    });
  if (error.status === 404) return refuse('not_found', error.message);
  if (error.status === 413)
    return refuse('resource_exhausted', error.message, {
      code: 'core.chat.attachment.tooLarge',
    });
  if (error.status >= 500)
    return refuse('unavailable', error.message, {
      retry: { kind: 'same_idempotency_key' },
    });
  return refuse('invalid_argument', error.message);
}

/**
 * Agentic Core's refusal, as the REST route forwards its status, without
 * Core's own message: an outage stays retryable under the same key.
 */
function coreRefusal(error: CoreApiError): WebCoreError {
  if (error.status === 413)
    return refuse('resource_exhausted', 'The attachment is too large.', {
      code: 'core.chat.attachment.tooLarge',
    });
  if (error.status === 415)
    return refuse(
      'invalid_argument',
      'The attachment media type is not supported.',
      {
        code: 'core.chat.attachment.unsupportedType',
        details: { field: 'mediaType' },
      },
    );
  if (error.status === 404)
    return refuse('not_found', 'The chat was not found.');
  if (error.status >= 400 && error.status < 500)
    return refuse('invalid_argument', 'The attachment was refused.');
  return refuse('unavailable', 'The attachment could not be stored.', {
    retry: { kind: 'same_idempotency_key' },
  });
}

export async function uploadWebCoreChatAttachment(
  session: WebCoreSession,
  params: CoreChatAttachmentUploadParams,
): Promise<CoreChatAttachmentUploadResult> {
  const unserved = unservedScope(session, params.scope, [
    'workspaceId',
    'worktreeId',
  ]);
  if (unserved !== null) throw unserved;
  const access = await chatInScope(
    session,
    params.scope,
    params.chatId,
    'PROMPT',
  );
  // As on the REST route, only the chat's owner attaches files.
  if (!access.actor.isOwner)
    throw refuse(
      'permission_denied',
      "Only the chat's owner can attach files.",
    );
  const bytes = decoded(params);
  return withIdempotency(
    session,
    { name: 'core.chat.attachment.upload', result: UPLOAD.result },
    params._meta.idempotencyKey,
    params,
    async (): Promise<CoreChatAttachmentUploadResult> => {
      try {
        const uploaded = await uploadCloudChatAttachmentBytes({
          userId: session.user.id,
          chat: access.chat,
          bytes: () => Promise.resolve(bytes),
          filename: params.filename,
          mediaType: params.mediaType,
          signal: session.request.signal,
        });
        // The service already checked Core's filename, type, size and digest.
        return {
          attachment: {
            attachmentId: uploaded.attachmentId,
            filename: uploaded.filename,
            mediaType: params.mediaType,
            size: uploaded.size,
            contentSha256: uploaded.contentSha256,
            storageKind: 'blob',
            source: uploaded.source,
          },
        };
      } catch (error) {
        if (error instanceof CloudChatAttachmentError)
          throw uploadRefusal(error);
        if (error instanceof CoreApiError) throw coreRefusal(error);
        throw error;
      }
    },
  );
}

/** The rollout gate the REST upload route checks too. */
export function attachmentUploadAvailable(): boolean {
  return CLOUD_CHAT_CAPABILITIES.chatAttachments === true;
}

export const WEB_CORE_CHAT_ATTACHMENT_OPERATIONS = {
  'core.chat.attachment.upload': defineWebCoreOperation(
    'core.chat.attachment.upload',
    UPLOAD,
    ({ session, params }) => uploadWebCoreChatAttachment(session, params),
    attachmentUploadAvailable,
  ),
};
