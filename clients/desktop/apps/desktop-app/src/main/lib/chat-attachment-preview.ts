import {
  readChatAttachmentPreview as readWithOpener,
  type ChatAttachmentPreview,
  type ChatAttachmentPreviewDiagnosticStage,
  type ChatAttachmentPreviewSources,
  type ChatAttachmentPreviewTarget,
} from '@canopy/core-runtime/node/chat/attachment-preview';
import { openRegularFileForRead } from './authorized-file-open';

/*
 * CAN-9199: the containment lives in core-runtime, shared with the daemon
 * chat host, so both read under the same rules. Electron main opens the
 * proven file through its authorized open, which also keeps workflow
 * assistant storage closed.
 */
export {
  ChatAttachmentPreviewError,
  attachmentPreviewRefusal,
  sniffAttachmentPreviewMediaType,
  type AttachmentPreviewRootCandidate,
  type ChatAttachmentPreview,
  type ChatAttachmentPreviewDiagnosticStage,
  type ChatAttachmentPreviewFailureReason,
  type ChatAttachmentPreviewSources,
  type ChatAttachmentPreviewTarget,
} from '@canopy/core-runtime/node/chat/attachment-preview';

/** {@link readWithOpener} with Electron main's authorized open. */
export function readChatAttachmentPreview(
  sources: ChatAttachmentPreviewSources,
  target: ChatAttachmentPreviewTarget,
  options: {
    readonly signal?: AbortSignal;
    readonly diagnose?: (
      stage: ChatAttachmentPreviewDiagnosticStage,
      code: string,
    ) => void;
    readonly afterLeafCheck?: () => Promise<void>;
    readonly afterOpen?: () => Promise<void>;
  } = {},
): Promise<ChatAttachmentPreview> {
  return readWithOpener(sources, target, {
    ...options,
    openFile: openRegularFileForRead,
  });
}
