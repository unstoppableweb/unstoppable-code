'use client';

import {
  forwardRef,
  useEffect,
  useRef,
  type ChangeEvent,
  type ClipboardEvent,
  type JSX,
} from 'react';
import { TextInput, type TextInputProps } from '../primitives/Field';

export type OneTimeCodeFormat = 'numeric' | 'text';

export interface OneTimeCodeInputProps extends Omit<
  TextInputProps,
  | 'value'
  | 'onChange'
  | 'onPaste'
  | 'type'
  | 'inputMode'
  | 'autoComplete'
  | 'mono'
  | 'align'
> {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly format?: OneTimeCodeFormat;
  readonly length?: number;
  readonly onComplete?: (code: string) => void;
}

function normalizeCode(
  raw: string,
  format: OneTimeCodeFormat,
  length: number,
): string {
  return format === 'numeric'
    ? raw.replace(/[^0-9]/g, '').slice(0, length)
    : raw;
}

export const OneTimeCodeInput = forwardRef<
  HTMLInputElement,
  OneTimeCodeInputProps
>(function OneTimeCodeInput(
  {
    value,
    onValueChange,
    format = 'numeric',
    length = 6,
    onComplete,
    ...props
  },
  ref,
): JSX.Element {
  const completedRef = useRef<string | null>(null);

  useEffect(() => {
    if (value.length < length || format !== 'numeric') {
      completedRef.current = null;
    }
  }, [value, length, format]);

  const update = (next: string): void => {
    onValueChange(next);
    if (format !== 'numeric') return;
    if (next.length < length) {
      completedRef.current = null;
      return;
    }
    if (completedRef.current === next) return;
    completedRef.current = next;
    onComplete?.(next);
  };

  return (
    <TextInput
      {...props}
      ref={ref}
      type="text"
      inputMode={format === 'numeric' ? 'numeric' : 'text'}
      autoComplete="one-time-code"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      mono
      align="center"
      value={value}
      onChange={(event: ChangeEvent<HTMLInputElement>): void =>
        update(normalizeCode(event.target.value, format, length))
      }
      onPaste={(event: ClipboardEvent<HTMLInputElement>): void => {
        const pasted = event.clipboardData.getData('text');
        if (!pasted) return;
        event.preventDefault();
        update(normalizeCode(pasted.trim(), format, length));
      }}
    />
  );
});
