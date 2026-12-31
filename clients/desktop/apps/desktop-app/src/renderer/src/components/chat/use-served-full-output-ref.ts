import { useContext } from 'react';
import { ToolOutputReaderContext } from '@canopy/ui-app';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';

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
