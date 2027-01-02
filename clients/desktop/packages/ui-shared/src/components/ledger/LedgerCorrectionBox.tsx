'use client';

import { Tooltip } from '../../primitives/Tooltip';

import { useEffect, useId, useRef, type JSX, type KeyboardEvent } from 'react';
import { countLedgerCodePoints } from '../../lib/ledger-display';
import { Button } from '../../primitives/Button';
import { TextArea, FieldError } from '../../primitives/Field';
import { useMediaQuery } from '../../primitives/useMediaQuery';
import { LedgerActorAvatar } from './LedgerActorAvatar';
import { LEDGER_FORM_LIMITS } from './LedgerEntryForm';
import type { LedgerDensity } from './ledger-entry-slots';

export interface LedgerCorrectionBoxProps {
  readonly density: LedgerDensity;
  readonly personName: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onDiscard: () => void;
  readonly onMoreOptions?: () => void;
  readonly saving: boolean;
  readonly problem: string | null;
  readonly disabledReason?: string | null;
}

export function LedgerCorrectionBox({
  personName,
  value,
  onChange,
  onSubmit,
  onDiscard,
  onMoreOptions,
  saving,
  problem,
  disabledReason,
}: LedgerCorrectionBoxProps): JSX.Element {
  const reasonId = useId();
  const problemId = useId();
  const countId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const startedEmpty = useRef(value.trim().length === 0 && !coarsePointer);
  useEffect(() => {
    if (startedEmpty.current) inputRef.current?.focus();
  }, []);

  const reason = disabledReason ?? undefined;
  const blocked = reason !== undefined;
  const hasText = value.trim().length > 0;
  const contentCount = countLedgerCodePoints(value);
  const overLimit = contentCount > LEDGER_FORM_LIMITS.content;
  const canSubmit = hasText && !overLimit && !saving && !blocked;
  const submit = (): void => {
    if (canSubmit) onSubmit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div data-testid="ledger-correction-box" className="flex gap-2">
      <LedgerActorAvatar kind="user" name={personName} size="small" localUser />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Tooltip
          replayBlock
          label={reason}
          clamp={false}
          disabled={!reason}
          className="w-full"
        >
          <span tabIndex={blocked ? 0 : undefined} className="w-full">
            <TextArea
              rows={1}
              value={value}
              onChange={(event) => onChange(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Add a correction"
              aria-label="Add a correction"
              aria-describedby={
                [problem ? problemId : null, blocked ? reasonId : null, countId]
                  .filter(Boolean)
                  .join(' ') || undefined
              }
              ref={inputRef}
              disabled={blocked}
              readOnly={saving}
              data-testid="ledger-correction-input"
              className="w-full"
            />
          </span>
        </Tooltip>
        {problem !== null && (
          <FieldError
            id={problemId}
            announce
            data-testid="ledger-correction-problem"
          >
            {problem}
          </FieldError>
        )}
        {blocked && (
          <p id={reasonId} className="text-2xs fg-tertiary">
            {reason}
          </p>
        )}
        <p
          id={countId}
          className={`text-2xs tabular-nums ${overLimit ? 'fg-destructive' : 'fg-tertiary'}`}
        >
          {`${contentCount}/${LEDGER_FORM_LIMITS.content}`}
        </p>
        <div className="flex items-center justify-between gap-2">
          {onMoreOptions !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={saving}
              data-testid="ledger-correction-more"
              onClick={onMoreOptions}
            >
              More options
            </Button>
          )}
          <div
            className={`flex items-center gap-1 ${onMoreOptions === undefined ? 'ml-auto' : ''}`}
          >
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={saving}
              data-testid="ledger-correction-discard"
              onClick={onDiscard}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              size="compact"
              disabled={!canSubmit}
              data-testid="ledger-correction-save"
              onClick={submit}
            >
              {saving ? 'Saving…' : 'Add correction'}
            </Button>
          </div>
        </div>
        <p className="text-2xs fg-tertiary">
          A correction is a new entry linked to this one, which stays as it is.
        </p>
      </div>
    </div>
  );
}
