import { useMemo, type JSX } from 'react';
import { ChatMessageView } from '@canopy/ui-app';
import type { MemoryTranscriptMessageProps } from '@canopy/ui-app/settings/memory/memory-settings-slots';
import { toDesktopTranscriptChatMessage } from './desktop-transcript-message';

export function DesktopTranscriptMessage({
  message,
}: MemoryTranscriptMessageProps): JSX.Element {
  const chatMessage = useMemo(
    () => toDesktopTranscriptChatMessage(message),
    [message],
  );
  return <ChatMessageView message={chatMessage} />;
}
