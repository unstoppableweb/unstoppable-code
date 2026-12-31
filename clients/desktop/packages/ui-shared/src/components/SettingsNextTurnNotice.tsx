'use client';

import type { JSX } from 'react';
import { Notice } from '../primitives/Notice';

/**
 * Shown while a reply runs after the chat's settings changed (CAN-7356): a
 * new message can't join that reply, so it waits in the queue. The copy
 * matches the queued row's `settings_change` reason and names the row's
 * Interrupt pill, which stops the reply and sends with the new settings.
 */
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
