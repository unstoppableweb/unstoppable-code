import type { RemoteControlChatCloudAttachmentRef } from '@canopy/protocol/remote-control/shell';

export interface PendingCloudAttachment {
  localId: string;
  file: File;
  filename: string;
  sizeBytes: number;
  mediaType: string;
  state: 'staged' | 'uploading' | 'ready' | 'error';
  uploaded?: RemoteControlChatCloudAttachmentRef;
  sendStarted?: boolean;
  abort?: AbortController;
  error?: string;
  /** `false` when retrying can't fix the error. */
  retryable?: boolean;
}

export function invalidatePendingAttachmentUpload(
  attachment: PendingCloudAttachment,
): PendingCloudAttachment {
  return {
    ...attachment,
    uploaded: undefined,
    sendStarted: false,
    state: 'error',
    error: 'Attachment upload failed',
  };
}
