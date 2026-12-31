import { type JSX, useEffect, useState } from 'react';
import { SettingsTextField } from '../SettingsLayout';

interface CommittedNumberFieldProps {
  readonly id: string;
  /** The saved value. `null` shows an empty field. */
  readonly value: number | null;
  readonly min: number;
  readonly max: number;
  /**
   * An empty field saves `null` (no limit). Without it, clearing the field
   * puts the saved value back.
   */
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

/**
 * A whole number in the short settings field. It saves when it loses focus
 * or on Enter, not on every keystroke, so clearing the field to type a new
 * number never saves the empty value on the way. Out-of-range numbers snap
 * to the nearest allowed one; anything that is not a number goes back to
 * the saved value, also where an empty field would mean "no limit".
 */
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
    // A number field reports text it cannot read ("1e", "-") as an empty
    // value with `badInput` set. That is a typo, not a cleared field: the
    // saved value comes back, written to the element too, because the draft
    // may already equal it and React would then leave the typed text in place.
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
