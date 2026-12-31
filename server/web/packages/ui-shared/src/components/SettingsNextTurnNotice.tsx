'use client';

import type { JSX } from 'react';
import { Notice } from '../primitives/Notice';

export const SETTINGS_NEXT_TURN_NOTICE_COPY = {
  title: 'New settings apply after this reply',
  message:
    'A message you send now waits in the queue. Its Interrupt button sends it right away.',
} as const;

export function SettingsNextTurnNotice(): JSX.Element {
  return (
    <Notice
      intent="neutral"
      title={SETTINGS_NEXT_TURN_NOTICE_COPY.title}
      data-testid="settings-next-turn-notice"
    >
      {SETTINGS_NEXT_TURN_NOTICE_COPY.message}
    </Notice>
  );
}
