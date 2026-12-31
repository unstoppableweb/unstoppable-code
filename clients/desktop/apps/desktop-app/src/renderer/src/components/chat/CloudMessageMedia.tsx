import { useMemo, type JSX } from 'react';
import {
  ChatMessageMedia,
  useChatMessageAttachmentSplit,
} from '@canopy/ui-app';
import { cloudMessageAttachments } from '@/cloud-chats/cloud-message-attachments';

export function CloudMessageMedia({
  attachmentPaths,
  alone = false,
}: {
  readonly attachmentPaths: readonly string[];
  readonly alone?: boolean;
}): JSX.Element | null {
  const attachments = useMemo(
    () => cloudMessageAttachments(attachmentPaths),
    [attachmentPaths],
  );
  const { media, onMediaFailed } = useChatMessageAttachmentSplit(attachments);
  return (
    <ChatMessageMedia
      media={media}
      onMediaFailed={onMediaFailed}
      alone={alone}
    />
  );
}
