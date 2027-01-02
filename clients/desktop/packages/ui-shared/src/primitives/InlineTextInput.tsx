'use client';

import {
  forwardRef,
  useRef,
  useState,
  type ForwardedRef,
  type InputHTMLAttributes,
  type JSX,
  type KeyboardEvent,
} from 'react';

type InlineTextInputBaseProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  | 'value'
  | 'defaultValue'
  | 'onChange'
  | 'type'
  | 'size'
  | 'aria-label'
  | 'aria-labelledby'
> & {
  readonly value: string;
  readonly onCommit: (next: string) => void;
  readonly onCancel?: () => void;
  readonly onDraftChange?: (draft: string) => void;
  readonly className?: string;
  readonly size?: 'body' | 'inherit';
  readonly grow?: boolean;
};

export type InlineTextInputProps = InlineTextInputBaseProps &
  (
    | { readonly 'aria-label': string; readonly 'aria-labelledby'?: string }
    | { readonly 'aria-label'?: string; readonly 'aria-labelledby': string }
  );

const INLINE_SIZE_CLASS = {
  body: 'h-7 text-s pointer-coarse:h-11 pointer-coarse:text-m',
  inherit: 'py-0',
} as const;

const INLINE_CLASS =
  'min-w-0 truncate rounded-row bg-transparent px-2 fg-primary outline-none transition-shadow placeholder:fg-tertiary focus:shadow-field-focus aria-invalid:shadow-field-invalid aria-invalid:focus:shadow-field-invalid-focus disabled:cursor-not-allowed disabled:fg-disabled';

function assignRef(
  ref: ForwardedRef<HTMLInputElement>,
  element: HTMLInputElement | null,
): void {
  if (typeof ref === 'function') ref(element);
  else if (ref) ref.current = element;
}

export const InlineTextInput = forwardRef<
  HTMLInputElement,
  InlineTextInputProps
>(function InlineTextInput(
  {
    value,
    onCommit,
    onCancel,
    onDraftChange,
    className = '',
    size = 'body',
    grow = false,
    onKeyDown,
    onFocus,
    onBlur,
    ...props
  },
  ref,
): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(value);
  const [typed, setTyped] = useState(false);
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  const shown = editing && typed ? draft : value;

  const commit = (): void => {
    if (typed && draft !== value) onCommit(draft);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      inputRef.current?.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelled.current = true;
      setDraft(value);
      onCancel?.();
      inputRef.current?.blur();
    }
  };

  return (
    <input
      {...props}
      ref={(element) => {
        inputRef.current = element;
        assignRef(ref, element);
      }}
      type="text"
      value={shown}
      onChange={(event) => {
        setTyped(true);
        setDraft(event.target.value);
        onDraftChange?.(event.target.value);
      }}
      onFocus={(event) => {
        cancelled.current = false;
        setTyped(false);
        setDraft(value);
        setEditing(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        if (!cancelled.current) commit();
        cancelled.current = false;
        setEditing(false);
        onBlur?.(event);
      }}
      onKeyDown={handleKeyDown}
      size={grow ? Math.max(shown.length, 4) : undefined}
      className={`${INLINE_CLASS} ${INLINE_SIZE_CLASS[size]} ${grow ? 'max-w-full' : 'w-full'}${className ? ` ${className}` : ''}`}
    />
  );
});

InlineTextInput.displayName = 'InlineTextInput';
