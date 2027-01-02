import { join } from 'node:path';
import { isDesktopPeerCaller } from '@canopy/core-runtime';
import {
  ChatAttachmentPreviewError,
  sniffAttachmentPreviewMediaType,
  type ChatAttachmentPreview,
} from '@canopy/core-runtime/node/chat/attachment-preview';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  openWorkflowAttachmentBlob,
  WORKFLOW_ATTACHMENT_NAME,
  WORKFLOW_ATTACHMENTS_ROOT_NAME,
} from '@canopy/core-runtime/node/workflow/attachment-blobs';
import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  type CanopyCallerDescriptor,
  type CanopyQueryParams,
} from '@canopy/protocol/canopy-core';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { isChatStorageEscape } from './chat-storage-refusals';
import {
  checkWorkflowOwner,
  fileFault,
  isPassing,
  readSealedAttachment,
  tryAgain,
  type DaemonWorkflowAttachmentAccess,
} from './chat-host-workflow-owner';
import { workflowAttachmentNames } from './chat-host-workflow-scopes';

export interface DaemonWorkflowAttachmentPreviewOptions {
  readonly dataRoot: string;
  readonly access: DaemonWorkflowAttachmentAccess;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}

export async function readDaemonWorkflowAttachmentPreview(
  options: DaemonWorkflowAttachmentPreviewOptions,
  params: CanopyQueryParams<'core.chat.attachmentPreview.bytes'>,
  context: {
    readonly caller: CanopyCallerDescriptor;
    readonly signal: AbortSignal;
  },
): Promise<ChatAttachmentPreview> {
  const { scope, messageId, path: name } = params;
  const scopeId = scope.worktreeId;
  const live = (): void => {
    if (context.signal.aborted)
      throw new ChatAttachmentPreviewError('cancelled');
  };
  if (
    !isDesktopPeerCaller(context.caller) ||
    !WORKFLOW_ATTACHMENT_NAME.test(name)
  )
    throw new ChatAttachmentPreviewError('refused');
  const sealer = await options.access.sealer();
  const before = await checkWorkflowOwner(options, sealer, scopeId);
  live();
  const repository = options.getRepository();
  if (!repository) throw new ChatAttachmentPreviewError('unavailable');
  try {
    await assertDerivedChatStorageConfined(options.dataRoot, scope);
  } catch (error) {
    throw fileFault(error);
  }
  const message = await repository
    .readStoredParentMessage(
      { projectId: scope.workspaceId, worktreeId: scopeId },
      scope.chatId,
      messageId,
    )
    .catch((error: unknown): never => {
      throw isPassing(error) || isChatStorageEscape(error)
        ? fileFault(error)
        : error;
    });
  if (!workflowAttachmentNames(message?.attachmentPaths).includes(name))
    throw new ChatAttachmentPreviewError('not-attachment');
  live();
  const blob = await openWorkflowAttachmentBlob(
    sealer,
    { scopeId, owner: before.owner, name },
    await readSealedAttachment(
      join(options.dataRoot, WORKFLOW_ATTACHMENTS_ROOT_NAME, scopeId),
      name,
      CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
    ),
  );
  if (!blob) throw new ChatAttachmentPreviewError('missing');
  if (blob.bytes.byteLength > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES)
    throw new ChatAttachmentPreviewError('too-large');
  const mediaType = sniffAttachmentPreviewMediaType(blob.bytes);
  if (mediaType === null)
    throw new ChatAttachmentPreviewError('unsupported-type');
  const after = await checkWorkflowOwner(options, sealer, scopeId);
  if (after.owner !== before.owner || after.revision !== before.revision)
    throw new ChatAttachmentPreviewError('refused');
  if (after.accountEpoch !== before.accountEpoch)
    throw tryAgain('The account was announced again during the read.');
  live();
  return { mediaType, bytes: blob.bytes };
}
