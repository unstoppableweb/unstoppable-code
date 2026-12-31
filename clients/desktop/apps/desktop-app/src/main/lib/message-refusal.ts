import type { AppErrorCopy } from '@canopy/protocol/app-errors';
import {
  assertFileReferencePaths,
  validateAttachmentPath,
} from '@canopy/core-runtime/node/chat/host-attachment-prompt';
import type { CopilotVaultRefusalCode } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { isRecord } from './type-guards';

export class MessageRefusedBeforeSaveError extends Error {
  public constructor(
    message: string,
    public readonly shownCopy?: AppErrorCopy,
    public readonly code:
      | 'background_service_unavailable'
      | CopilotVaultRefusalCode = 'background_service_unavailable',
  ) {
    super(message);
    this.name = 'MessageRefusedBeforeSaveError';
  }
}

export function assertSendableFileNames(
  { fileReferences }: Pick<ChatSendMessageRequest, 'fileReferences'>,
  resolved = false,
): void {
  try {
    assertFileReferencePaths(
      resolved
        ? fileReferences
        : fileReferences?.filter(
            (reference) =>
              !('file' in reference) || 'absolutePath' in reference,
          ),
    );
  } catch {
    throw new MessageRefusedBeforeSaveError(
      'A mentioned file has a name that cannot be sent to the agent.',
    );
  }
}

export function assertSendableAttachments(
  attachmentPaths: readonly string[],
  attachmentBaseDir: string,
): void {
  try {
    for (const path of attachmentPaths)
      validateAttachmentPath(path, attachmentBaseDir);
  } catch {
    throw new MessageRefusedBeforeSaveError(
      "An attached file is outside this task's attachments folder.",
    );
  }
}

export function assertSendableNamesAsReceived({
  fileReferences,
}: Pick<ChatSendMessageRequest, 'fileReferences'>): void {
  assertSendableFileNames({
    fileReferences: fileReferences?.flatMap((reference) => {
      if (!isRecord(reference) || !('file' in reference)) return [reference];
      const { file } = reference;
      return isRecord(file) && typeof file.relativePath === 'string'
        ? [{ ...reference, absolutePath: file.relativePath }]
        : [];
    }),
  });
}
