'use client';

import type { JSX, ReactNode } from 'react';
import {
  MemorySettingsSlotsProvider,
  type MemorySettingsSlots,
  type MemoryTranscriptMessageProps,
} from '@canopy/ui-app/settings/memory/memory-settings-slots';
import { ChatMessageRenderer } from '@/components/remote-control/chat/message-renderer';

function WebTranscriptMessage({
  message,
}: MemoryTranscriptMessageProps): ReactNode {
  return <ChatMessageRenderer message={message} />;
}

const WEB_MEMORY_SETTINGS_SLOTS: MemorySettingsSlots = {
  TranscriptMessage: WebTranscriptMessage,
};

export function WebMemorySettingsSlots({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <MemorySettingsSlotsProvider slots={WEB_MEMORY_SETTINGS_SLOTS}>
      {children}
    </MemorySettingsSlotsProvider>
  );
}
