'use client';

import type { JSX } from 'react';
import { CHAT_DETAILS, type ChatDetail } from '@canopy/protocol/chat-detail';
import { SettingsSelect } from '../primitives/SettingsSelect';

export const CHAT_DETAIL_LABEL = 'Chat detail';

export const CHAT_DETAIL_COPY: Readonly<
  Record<ChatDetail, { readonly label: string; readonly description: string }>
> = {
  compact: {
    label: 'Default',
    description: 'Group steps in one row. Expand it to see each step.',
  },
  detailed: {
    label: 'Detailed',
    description: 'Show each step in its own row.',
  },
};

export function ChatDetailControl({
  value,
  onChange,
  disabled = false,
}: {
  /** The saved level, or `null` while it loads (no level is chosen). */
  readonly value: ChatDetail | null;
  readonly onChange: (next: ChatDetail) => void;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <SettingsSelect<ChatDetail>
      aria-label={CHAT_DETAIL_LABEL}
      value={value}
      onValueChange={onChange}
      disabled={disabled}
      busy={value === null}
      data-testid="chat-detail-control"
      options={CHAT_DETAILS.map((detail) => ({
        value: detail,
        label: CHAT_DETAIL_COPY[detail].label,
        testId: `chat-detail-${detail}`,
      }))}
    />
  );
}
