import { useContext } from 'react';
import { ToolOutputReaderContext } from '@canopy/ui-app';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';

/**
 * A tool result's full output reference, or undefined in a chat on another
 * computer that doesn't serve it (CAN-9186), so its card keeps the preview.
 * The reader follows the current connection, so this does too.
 */
export function useServedFullOutputRef<T>(
  reference: T | undefined,
): T | undefined {
  const read = useContext(ToolOutputReaderContext);
  const target = useContext(ChatMarkdownFileTargetContext);
  return read === null &&
    target !== null &&
    isPairedComputerId(target.projectId)
    ? undefined
    : reference;
}
