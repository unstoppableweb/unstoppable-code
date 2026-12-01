'use client';

import type { JSX } from 'react';
import { CHAT_DETAILS, type ChatDetail } from '@canopy/protocol/chat-detail';
import { SettingsSelect } from '../primitives/SettingsSelect';

export const CHAT_DETAIL_LABEL = 'Chat detail';

/**
 * Each level's label, and what it shows in words short enough for one
 * subtitle line in a Settings row.
 *
 * The labels read as one scale from most to least (Detailed, Standard,
 * Compact), in the order the menu lists them, so nobody has to guess where a
 * level sits; the middle one is the default. The saved value of Standard is
 * still `recent`. The two folded levels differ only while an agent works, so
 * their descriptions say what shows then (Daniil, 2026-11-26).
 */
export const CHAT_DETAIL_COPY: Readonly<
  Record<ChatDetail, { readonly label: string; readonly description: string }>
> = {
  detailed: {
    label: 'Detailed',
    description: 'Every step the agent takes gets its own row.',
  },
  recent: {
    label: 'Standard',
    description:
      'Steps fold into one row. The latest 3 show while an agent works.',
  },
  compact: {
    label: 'Compact',
    description:
      'Steps fold into one row. One line shows what the agent is doing.',
  },
};

/**
 * The "Chat detail" picker (Detailed / Standard / Compact), shared by desktop
 * Settings → Appearance and web Account → Appearance: one dropdown in the
 * row's control, like the page's other choices. The row describes the chosen level in words
 * ({@link CHAT_DETAIL_COPY}); each host owns where the choice is saved.
 */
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
