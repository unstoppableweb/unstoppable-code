import { useMemo } from 'react';
import type { CloudChatUploadTarget } from '@canopy/desktop-shared/types';
import type { RemoteControlChatMessageAttachment } from '@canopy/protocol/remote-control/shell';
import { mediaTypeForAttachmentFilename } from '@canopy/protocol/cloud-attachments';
import type { ChatMessageAttachmentInteraction } from '@canopy/ui-app';
import { webCoreLocalId } from '@/lib/chat-authority';
import {
  cloudAttachmentIdOfPath,
  cloudAttachmentPath,
  isCloudAttachmentPath,
} from './cloud-chat-attachments';
import { loadCloudAttachmentThumbnail } from './cloud-attachment-thumbnails';

export function cloudMessageAttachments(
  paths: readonly string[] | undefined,
): RemoteControlChatMessageAttachment[] {
  return (paths ?? []).flatMap((path) => {
    const attachmentId = cloudAttachmentIdOfPath(path);
    if (attachmentId === null) return [];
    const filename = path.slice(path.lastIndexOf('/') + 1);
    return [
      {
        attachmentId,
        assetId: attachmentId,
        filename,
        mediaType:
          mediaTypeForAttachmentFilename(filename) ??
          'application/octet-stream',
      },
    ];
  });
}

export function hasCloudAttachments(
  paths: readonly string[] | undefined,
): boolean {
  return (paths ?? []).some(isCloudAttachmentPath);
}

export function cloudAttachmentDownload(
  target: CloudChatUploadTarget,
): (attachment: RemoteControlChatMessageAttachment) => Promise<void> {
  return async (attachment) => {
    const result = await window.api.cloudChats.downloadFile(target, {
      kind: 'attachment',
      id: attachment.attachmentId,
      filename: attachment.filename,
    });
    if (!result.ok && result.reason !== 'canceled')
      throw new Error(`Couldn't save ${attachment.filename}.`);
  };
}

export function cloudAttachmentThumbnails(
  target: CloudChatUploadTarget,
): NonNullable<ChatMessageAttachmentInteraction['resolveImage']> {
  const chatId = webCoreLocalId(target.key);
  return async (reference) => {
    if (chatId === null) return null;
    const src = await loadCloudAttachmentThumbnail(
      window.canopyCore,
      chatId,
      cloudAttachmentPath(reference.assetId, reference.filename ?? ''),
    );
    return src === null ? null : { src };
  };
}

export function useCloudChatAttachmentInteraction(
  target: CloudChatUploadTarget | null,
): ChatMessageAttachmentInteraction | null {
  return useMemo(
    () =>
      target === null
        ? null
        : {
            onDownload: cloudAttachmentDownload(target),
            imageSrc: () => null,
            resolveImage: cloudAttachmentThumbnails(target),
          },
    [target],
  );
}
