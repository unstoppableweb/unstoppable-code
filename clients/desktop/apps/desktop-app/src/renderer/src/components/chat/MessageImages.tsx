import { useCallback, useContext, useMemo, type JSX } from 'react';
import {
  MessageFileTile,
  MessageMediaRow,
  MessageMediaTile,
} from '@canopy/ui-shared/components';
import { AttachmentPreviewPopover } from '@/components/shared/AttachmentPreviewPopover';
import { useDesktopMediaViewer } from '@/components/shared/useDesktopMediaViewer';
import { useAttachmentHover } from '@/hooks/useAttachmentHover';
import { getFilenameFromPath } from '@/lib/file-type';
import type { SentAttachment } from '@/hooks/useSentAttachments';
import { isCloudAttachmentPath } from '@/cloud-chats/cloud-chat-attachments';
import { useWorkspaceAccess } from '@/lib/workspace-access';
import { useGitHubStore } from '@/stores/githubStore';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { captureWorkflowOwnerSelection } from '@/components/pipeline/pipelineAssistantScope';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';

/**
 * Everything sent with a user message, inside its bubble, in the shared
 * media row the web also mounts: images and videos as the pictures
 * themselves (a video as its first frame with a play mark), other files as
 * tiles with their type and name. Clicking an image or a video opens the
 * message's pictures and videos in the in-app viewer, at that one; clicking
 * a file opens it in the system's default app. Resting on a file shows its
 * preview. A cloud chat's attachments are the shared message media's instead
 * (CAN-6775).
 */
export function MessageImages({
  attachments,
  alone = false,
  chatId,
  messageId,
}: {
  readonly attachments: readonly SentAttachment[];
  /** The message has no text under the row. */
  readonly alone?: boolean;
  readonly chatId?: string;
  readonly messageId?: string;
}): JSX.Element | null {
  const addToast = useGitHubStore((state) => state.addToast);
  const {
    hoveredPath,
    anchorRef,
    handleMouseEnter,
    handleMouseLeave,
    popoverMouseEnter,
    popoverMouseLeave,
  } = useAttachmentHover();
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope =
    chatTarget !== null && isPairedComputerId(chatTarget.projectId);
  const workflowArchive =
    chatTarget !== null &&
    chatTarget.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isLegacyWorkflowArchiveScopeId(chatTarget.worktreeId);
  const open = useCallback(
    (absolutePath: string): void => {
      if (isPairedScope) return;
      void (async (): Promise<void> => {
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
        // Download inert bytes. The archive viewer never executes a document.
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
      })().catch(() => {
        addToast(
          `Couldn't open ${getFilenameFromPath(absolutePath)}.`,
          'error',
          undefined,
          { forceInApp: true },
        );
      });
    },
    [addToast, chatId, chatTarget, isPairedScope, messageId, workflowArchive],
  );
  // The message's images and videos, in attach order: the viewer's set. A
  // cloud chat's attachment has no file on this computer to show. A video is
  // read through the chat's own worktree, which need not be the selected one
  // (a chat in a pulled-out panel).
  // A read-only transcript's videos cannot be read for the viewer: a
  // published chat's byte reader serves the sealed copy's repositories only,
  // and a retained chat's review scope has no file roots. There the viewer
  // holds the images. A published chat may not hand a file to another app
  // either; a retained chat's files are this computer's own, so its videos
  // open in their default app, as they did before the viewer.
  const access = useWorkspaceAccess();
  const readOnly = access.mode === 'read-only';
  const sealed = readOnly && access.reason === 'shared-container';
  const {
    open: openViewer,
    viewer,
    tileLightbox,
  } = useDesktopMediaViewer(chatTarget ?? undefined, {
    canOpenExternal: !sealed,
  });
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
  // The tile's ramka trigger: its place in the viewer's set and its id.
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
          // A cloud chat's attachment has no file on this computer to open.
          const cloud = isCloudAttachmentPath(absolutePath);
          const onOpen =
            isPairedScope || cloud ? undefined : (): void => open(absolutePath);
          return attachment.kind === 'file' ? (
            <MessageFileTile
              key={absolutePath}
              file={{
                key: absolutePath,
                name,
                ...(onOpen === undefined ? {} : { onOpen }),
                ...(isPairedScope || workflowArchive
                  ? {}
                  : {
                      onHoverStart: (anchor): void =>
                        handleMouseEnter(absolutePath, anchor),
                      onHoverEnd: handleMouseLeave,
                    }),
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
                    ? sealed
                      ? {}
                      : { onOpen }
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
      {!isPairedScope && hoveredPath && (
        <AttachmentPreviewPopover
          absolutePath={hoveredPath}
          filename={getFilenameFromPath(hoveredPath)}
          anchorRef={anchorRef}
          onMouseEnter={popoverMouseEnter}
          onMouseLeave={popoverMouseLeave}
        />
      )}
    </>
  );
}
