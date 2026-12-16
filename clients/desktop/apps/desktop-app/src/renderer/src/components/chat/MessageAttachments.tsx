import { useContext, type JSX } from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { ChatMarkdownFileTargetContext } from '@/components/chat/chat-markdown-file-target';
import { getFilenameFromPath } from '@/lib/file-type';
import { FileTypeIcon } from '@canopy/ui-shared/icons';
import { FileAttachmentChip } from '@canopy/ui-shared/components';

interface MessageAttachmentsProps {
  attachmentPaths: readonly string[] | undefined;
}

export function MessageAttachments({
  attachmentPaths,
}: MessageAttachmentsProps): JSX.Element | null {
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  if (
    (chatTarget !== null && isPairedComputerId(chatTarget.projectId)) ||
    !attachmentPaths ||
    attachmentPaths.length === 0
  ) {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-1">
      {attachmentPaths.map((filePath) => {
        const filename = getFilenameFromPath(filePath);
        return (
          <FileAttachmentChip
            key={filePath}
            filename={filename}
            icon={
              <FileTypeIcon
                filename={filename}
                size="sm"
                className="shrink-0"
              />
            }
          />
        );
      })}
    </div>
  );
}
