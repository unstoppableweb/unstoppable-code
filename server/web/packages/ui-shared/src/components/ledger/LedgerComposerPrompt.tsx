'use client';

import { ControlButton } from '../../primitives/Button';
import { useId, type JSX } from 'react';
import { Tooltip } from '../../primitives/Tooltip';
import { LedgerActorAvatar } from './LedgerActorAvatar';
import type { LedgerDensity } from './ledger-entry-slots';

export interface LedgerComposerPromptProps {
  readonly density: LedgerDensity;
  readonly personName: string;
  readonly label?: string;
  readonly onOpen: () => void;
  readonly disabledReason?: string | null;
  readonly testId?: string;
}

export function LedgerComposerPrompt({
  density,
  personName,
  label = 'Add a task, decision or finding',
  onOpen,
  disabledReason,
  testId = 'ledger-composer-prompt',
}: LedgerComposerPromptProps): JSX.Element {
  const reasonId = useId();
  const reason = disabledReason ?? undefined;
  const disabled = reason !== undefined;
  const page = density === 'page';

  return (
    <section
      aria-label="Add an entry"
      className={`flex items-center gap-3 border-b border-line-base ${page ? 'pb-4' : 'pb-3'}`}
    >
      <LedgerActorAvatar
        kind="user"
        name={personName}
        size={page ? 'large' : 'small'}
        localUser
      />
      <Tooltip
        label={reason}
        disabled={!disabled}
        allowShrink
        className="flex-1"
      >
        <ControlButton
          type="button"
          data-testid={testId}
          aria-disabled={disabled || undefined}
          aria-describedby={disabled ? reasonId : undefined}
          onClick={disabled ? undefined : onOpen}
          presentation="ledger-composer-prompt"
          appearance={{ disabled: !!disabled, page: !!page }}
        >
          {label}
        </ControlButton>
      </Tooltip>
      {disabled && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </section>
  );
}
