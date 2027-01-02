'use client';

import type { JSX } from 'react';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { TextArea } from '../primitives/Field';

export function OrchestratorInstructionsPanel({
  value,
  onChange,
  testId,
  placeholder,
  disabled,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly testId: string;
  readonly placeholder: string;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <div className={`contents ${REPLAY_MASK_CLASS}`}>
      <TextArea
        fill
        density="settings"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        aria-label="Instructions"
        data-testid={testId}
        placeholder={placeholder}
      />
    </div>
  );
}
