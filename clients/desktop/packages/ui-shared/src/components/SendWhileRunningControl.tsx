'use client';

import type { JSX } from 'react';
import {
  SEND_WHILE_RUNNING_CHOICES,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import { SettingsSelect } from '../primitives/SettingsSelect';

export const SEND_WHILE_RUNNING_LABEL = 'When a turn is running';

/** Each choice's label, and what it does in one subtitle line. */
export const SEND_WHILE_RUNNING_COPY: Readonly<
  Record<
    SendWhileRunning,
    { readonly label: string; readonly description: string }
  >
> = {
  steer: {
    label: 'Steer',
    // Only Claude and Codex turns take a steer; other agents queue (CAN-10286).
    description:
      'Claude and Codex can get your message while they work, and other agents get it when they finish.',
  },
  queue: {
    label: 'Queue',
    description: 'A message you send waits until the agent finishes.',
  },
};

/**
 * The "When a turn is running" picker (Steer / Queue). Desktop shows it in
 * Settings → Models → Composer; each host owns where the choice is saved and
 * which choice applies while none is saved.
 *
 * The picker holds the saved choice, not the one that applies: while none is
 * saved it shows `fallback` as its placeholder and checks no option, so
 * picking either one, the shown one included, saves it.
 */
export function SendWhileRunningControl({
  value,
  fallback,
  onChange,
  disabled = false,
}: {
  /** The saved choice, or `null` while none is saved. */
  readonly value: SendWhileRunning | null;
  /** The choice that applies while none is saved. */
  readonly fallback: SendWhileRunning;
  readonly onChange: (next: SendWhileRunning) => void;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <SettingsSelect<SendWhileRunning>
      aria-label={SEND_WHILE_RUNNING_LABEL}
      value={value}
      placeholder={SEND_WHILE_RUNNING_COPY[fallback].label}
      onValueChange={onChange}
      disabled={disabled}
      data-testid="send-while-running-control"
      options={SEND_WHILE_RUNNING_CHOICES.map((choice) => ({
        value: choice,
        label: SEND_WHILE_RUNNING_COPY[choice].label,
        testId: `send-while-running-${choice}`,
      }))}
    />
  );
}
