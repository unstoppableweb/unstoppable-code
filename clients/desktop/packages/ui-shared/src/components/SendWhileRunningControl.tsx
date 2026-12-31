'use client';

import type { JSX } from 'react';
import {
  SEND_WHILE_RUNNING_CHOICES,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import { SettingsSelect } from '../primitives/SettingsSelect';

export const SEND_WHILE_RUNNING_LABEL = 'When a turn is running';

export const SEND_WHILE_RUNNING_COPY: Readonly<
  Record<
    SendWhileRunning,
    { readonly label: string; readonly description: string }
  >
> = {
  steer: {
    label: 'Steer',
    description:
      'Claude and Codex can get your message while they work, and other agents get it when they finish.',
  },
  queue: {
    label: 'Queue',
    description: 'A message you send waits until the agent finishes.',
  },
};

export function SendWhileRunningControl({
  value,
  fallback,
  onChange,
  disabled = false,
}: {
  readonly value: SendWhileRunning | null;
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
