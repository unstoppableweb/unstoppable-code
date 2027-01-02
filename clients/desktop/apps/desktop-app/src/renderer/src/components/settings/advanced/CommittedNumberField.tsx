import { type JSX, useEffect, useState } from 'react';
import { SettingsTextField } from '../SettingsLayout';

interface CommittedNumberFieldProps {
  readonly id: string;
  readonly value: number | null;
  readonly min: number;
  readonly max: number;
  readonly allowEmpty?: boolean;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly 'aria-label'?: string;
  readonly 'data-testid'?: string;
  readonly onCommit: (value: number | null) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function CommittedNumberField({
  id,
  value,
  min,
  max,
  allowEmpty = false,
  placeholder,
  disabled,
  'aria-label': ariaLabel,
  'data-testid': dataTestId,
  onCommit,
}: CommittedNumberFieldProps): JSX.Element {
  const saved = value === null ? '' : String(value);
  const [draft, setDraft] = useState(saved);
  useEffect(() => {
    setDraft(saved);
  }, [saved]);

  const commit = (input: HTMLInputElement): void => {
    if (input.validity.badInput) {
      setDraft(saved);
      input.value = saved;
      return;
    }
    const trimmed = draft.trim();
    if (trimmed === '') {
      if (allowEmpty) {
        if (value !== null) onCommit(null);
      } else {
        setDraft(saved);
      }
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) {
      setDraft(saved);
      return;
    }
    const next = clamp(parsed, min, max);
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };

  return (
    <SettingsTextField
      id={id}
      type="number"
      inputMode="numeric"
      width="compact"
      min={min}
      max={max}
      step={1}
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      onChange={(event): void => setDraft(event.target.value)}
      onBlur={(event): void => commit(event.currentTarget)}
      onKeyDown={(event): void => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit(event.currentTarget);
        }
      }}
    />
  );
}
