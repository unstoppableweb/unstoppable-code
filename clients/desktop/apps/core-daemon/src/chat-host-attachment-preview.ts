import { Buffer } from 'node:buffer';
import { join, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  ChatAttachmentPreviewError,
  attachmentPreviewRefusal,
  readChatAttachmentPreview,
  within,
  type AttachmentPreviewRootCandidate,
  type ChatAttachmentPreview,
} from '@canopy/core-runtime/node/chat/attachment-preview';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_SCOPE_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyQueryParams,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { openAttachmentNoFollow } from './chat-host-attachment-open';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { readDaemonWorkflowAttachmentPreview } from './chat-host-workflow-attachment-preview';
import type { DaemonWorkflowAttachmentAccess } from './chat-host-workflow-owner';
import { workflowScopeOpen } from './chat-host-workflow-scopes';

type BytesParams = CanopyQueryParams<'core.chat.attachmentPreview.bytes'>;
type BytesResult = CanopyQueryResult<'core.chat.attachmentPreview.bytes'>;

const ATTACHMENT_PREVIEW_READ_LIMIT = 4;

function previewAnswer({
  mediaType,
  bytes: view,
}: ChatAttachmentPreview): BytesResult {
  const bytes = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
  return {
    mediaType,
    data: bytes.toString('base64'),
    byteLength: bytes.byteLength,
  };
}

export interface DaemonAttachmentPreviewOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly workflowAttachments?: DaemonWorkflowAttachmentAccess;
  readonly diagnose?: (stage: string, code: string) => void;
}

export function createDaemonAttachmentPreviewBytes(
  options: DaemonAttachmentPreviewOptions,
): (
  params: BytesParams,
  context: {
    readonly caller: CanopyCallerDescriptor;
    readonly signal: AbortSignal;
  },
) => Promise<BytesResult> {
  const dataRoot = resolve(options.dataRoot);
  let reads = 0;
  const diagnose = (stage: string, code: string): void => {
    try {
      options.diagnose?.(stage, code);
    } catch {}
  };
  const rootsOf = async (scope: {
    projectId: string;
    worktreeId: string;
  }): Promise<readonly AttachmentPreviewRootCandidate[]> => {
    const { fileRoots } = options;
    if (!fileRoots?.resolveAttachmentsRoot) return [];
    const workspace = join(dataRoot, 'workspaces', scope.projectId);
    let root: string | null;
    try {
      root = await fileRoots.resolveAttachmentsRoot(scope);
    } catch {
      diagnose('attachment-root', 'resolve-failed');
      return [];
    }
    if (root === null) return [];
    const absolute = resolve(dataRoot, root);
    return absolute !== workspace && within(absolute, workspace)
      ? [{ anchor: dataRoot, root: absolute }]
      : [];
  };
  return async (params, context) => {
    if (reads >= ATTACHMENT_PREVIEW_READ_LIMIT)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Too many attachment previews are being read.',
        retry: { kind: 'same_request' },
      });
    reads += 1;
    try {
      const { scope } = params;
      if (
        !context.caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host) ||
        scope.targetId !== undefined ||
        (scope.authorityId !== undefined &&
          scope.authorityId !== context.caller.authorityId)
      )
        throw new ChatAttachmentPreviewError('refused');
      if (isDaemonWorkflowChatScope(scope.workspaceId, scope.worktreeId)) {
        const { workflowAttachments: access } = options;
        if (
          !access ||
          !workflowScopeOpen({
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
          })
        )
          throw new ChatAttachmentPreviewError('refused');
        return previewAnswer(
          await readDaemonWorkflowAttachmentPreview(
            { dataRoot, access, getRepository: options.getRepository },
            params,
            context,
          ),
        );
      }
      const repository = options.getRepository();
      if (!repository) throw new ChatAttachmentPreviewError('unavailable');
      const chatScope = {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      };
      const roots = await rootsOf(chatScope);
      if (roots.length === 0) throw new ChatAttachmentPreviewError('refused');
      try {
        await assertDerivedChatStorageConfined(dataRoot, scope);
      } catch {
        throw new ChatAttachmentPreviewError('refused');
      }
      const preview = await readChatAttachmentPreview(
        {
          attachmentPaths: async (target) => {
            let read;
            try {
              read = await repository.readLiveCommittedMessage(
                chatScope,
                target.chatId,
                target.messageId,
              );
            } catch {
              throw new ChatAttachmentPreviewError('refused');
            }
            if (read.kind !== 'read')
              throw new ChatAttachmentPreviewError('unavailable');
            return read.message?.role === 'user'
              ? read.message.attachmentPaths
              : undefined;
          },
          attachmentRoots: () => roots,
          excludedRoots: () => [join(dataRoot, 'app-workspaces')],
        },
        {
          ...chatScope,
          chatId: scope.chatId,
          messageId: params.messageId,
          path: params.path,
        },
        { openFile: openAttachmentNoFollow, signal: context.signal, diagnose },
      );
      if (context.signal.aborted)
        throw new ChatAttachmentPreviewError('cancelled');
      return previewAnswer(preview);
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      if (error instanceof ChatAttachmentPreviewError)
        throw attachmentPreviewRefusal(error);
      throw new CanopyOperationError(
        {
          kind: 'internal',
          message: 'Chat attachment preview read failed.',
          retry: { kind: 'never' },
        },
        error,
      );
    } finally {
      reads -= 1;
    }
  };
}
