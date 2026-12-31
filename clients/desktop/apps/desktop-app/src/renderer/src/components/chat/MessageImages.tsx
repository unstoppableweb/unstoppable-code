import { useCallback, useContext, useMemo, type JSX } from 'react';
import {
  MessageFileTile,
  MessageMediaRow,
  MessageMediaTile,
} from '@canopy/ui-shared/components';
import { useDesktopMediaViewer } from '@/components/shared/useDesktopMediaViewer';
import { getFilenameFromPath } from '@/lib/file-type';
import type { SentAttachment } from '@/hooks/useSentAttachments';
import { isCloudAttachmentPath } from '@/cloud-chats/cloud-chat-attachments';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { chatFailurePlace } from '@/stores/actionFailureStore';
import { raiseCardFailure } from './agent-artifact-navigation';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { captureWorkflowOwnerSelection } from '@/components/pipeline/pipelineAssistantScope';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';

export function MessageImages({
  attachments,
  alone = false,
  chatId,
  messageId,
}: {
  readonly attachments: readonly SentAttachment[];
  readonly alone?: boolean;
  readonly chatId?: string;
  readonly messageId?: string;
}): JSX.Element | null {
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope =
    chatTarget !== null && isPairedComputerId(chatTarget.projectId);
  const workflowArchive =
    chatTarget !== null &&
    chatTarget.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isLegacyWorkflowArchiveScopeId(chatTarget.worktreeId);
  const open = useCallback(
    async (absolutePath: string): Promise<void> => {
      if (isPairedScope) return;
      await (async (): Promise<void> => {
        if (!workflowArchive || !chatTarget) {
          await window.api.openExternalFile({ absolutePath });
          return;
        }
        if (!chatId || !messageId) return;
        const selection = captureWorkflowOwnerSelection();
        const result = await window.api.readFileDocumentBytes({
          absolutePath,
          workspaceTarget: chatTarget,
          workflowArchiveAttachment: { chatId, messageId },
        });
        if (!selection.isCurrent()) return;
        if (result.status !== 'ready')
          throw new Error('Attachment unavailable');
        const url = URL.createObjectURL(
          new Blob([Uint8Array.from(result.bytes)], {
            type: 'application/octet-stream',
          }),
        );
        const link = document.createElement('a');
        link.href = url;
        link.download = result.filename;
        link.click();
        URL.revokeObjectURL(url);
      })().catch((error: unknown) => {
        const origin =
          chatTarget && chatId
            ? chatFailurePlace({ ...chatTarget, chatId })
            : undefined;
        raiseCardFailure(origin, {
          source: 'chat-attachment-open',
          message: `Couldn't open ${getFilenameFromPath(absolutePath)}.`,
          caught: error,
          retry: () => open(absolutePath),
        });
      });
    },
    [chatId, chatTarget, isPairedScope, messageId, workflowArchive],
  );
  const readOnly = useWorkspaceIsReadOnly();
  const {
    open: openViewer,
    viewer,
    tileLightbox,
  } = useDesktopMediaViewer(chatTarget ?? undefined);
  const media = useMemo(
    () =>
      attachments.flatMap((attachment) =>
        attachment.kind === 'file' ||
        (readOnly && attachment.kind === 'video') ||
        isCloudAttachmentPath(attachment.absolutePath)
          ? []
          : [
              {
                absolutePath: attachment.absolutePath,
                kind: attachment.kind,
              },
            ],
      ),
    [attachments, readOnly],
  );
  const openMedia = useCallback(
    (absolutePath: string): void => {
      openViewer(
        media,
        media.findIndex((item) => item.absolutePath === absolutePath),
        { fromTile: true },
      );
    },
    [media, openViewer],
  );
  const lightboxFor = (absolutePath: string): ReturnType<typeof tileLightbox> =>
    tileLightbox(
      absolutePath,
      media.findIndex((item) => item.absolutePath === absolutePath),
    );
  if (attachments.length === 0) return null;
  return (
    <>
      <MessageMediaRow alone={alone}>
        {attachments.map((attachment) => {
          const { absolutePath } = attachment;
          const name = getFilenameFromPath(absolutePath);
          const cloud = isCloudAttachmentPath(absolutePath);
          const onOpen =
            isPairedScope || cloud
              ? undefined
              : (): void => void open(absolutePath);
          return attachment.kind === 'file' ? (
            <MessageFileTile
              key={absolutePath}
              file={{
                key: absolutePath,
                name,
                ...(onOpen === undefined ? {} : { onOpen }),
              }}
            />
          ) : (
            <MessageMediaTile
              key={absolutePath}
              image={{
                key: absolutePath,
                src: attachment.src,
                kind: attachment.kind,
                alt: name,
                ...(onOpen === undefined
                  ? {}
                  : readOnly && attachment.kind === 'video'
                    ? { onOpen }
                    : {
                        onOpen: (): void => openMedia(absolutePath),
                        lightbox: lightboxFor(absolutePath),
                      }),
              }}
            />
          );
        })}
      </MessageMediaRow>
      {viewer}
    </>
  );
}
