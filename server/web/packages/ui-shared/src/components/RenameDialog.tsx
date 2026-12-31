'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  DIALOG_CONFIRM_CHORD,
  DISMISS_CHORD,
  formatChord,
} from '../lib/shortcut-platform';
import { Button } from '../primitives/Button';
import { DialogModal } from '../primitives/DialogModal';
import { FormField } from '../primitives/FormField';
import { TextInput } from '../primitives/Field';
import { LoadingSpinner } from '../primitives/LoadingSpinner';

export interface RenameDialogProps {
  readonly title: string;
  readonly label: string;
  readonly initialValue: string;
  readonly placeholder?: string;
  readonly helperText?: string;
  readonly maxLength?: number;
  readonly submitLabel?: string;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onSubmit: (value: string) => void;
  readonly onClose: () => void;
  readonly ownerDocument?: Document;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly titleId?: string;
  readonly inputId?: string;
  readonly dataTestId?: string;
  readonly inputTestId?: string;
  readonly submitTestId?: string;
  readonly cancelTestId?: string;
  readonly children?: ReactNode;
}

export function RenameDialog({
  title,
  label,
  initialValue,
  placeholder,
  helperText,
  maxLength,
  submitLabel = 'Rename',
  busy = false,
  error = null,
  onSubmit,
  onClose,
  ownerDocument,
  restoreFocusRef,
  titleId,
  inputId,
  dataTestId,
  inputTestId,
  submitTestId,
  cancelTestId,
  children,
}: RenameDialogProps): JSX.Element {
  const [draft, setDraft] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const generatedId = useId();
  const fieldId = inputId ?? `${generatedId}-input`;
  const errorId = `${fieldId}-error`;
  const [submittedSinceEdit, setSubmittedSinceEdit] = useState(false);
  const visibleError =
    error !== null && error !== '' && submittedSinceEdit ? error : null;
  const describedBy = visibleError !== null ? errorId : undefined;

  useEffect(() => {
    inputRef.current?.select();
  }, []);

  const close = busy ? (): void => undefined : onClose;

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    setSubmittedSinceEdit(true);
    onSubmit(draft);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      event.preventDefault();
    }
  };

  return (
    <DialogModal
      variant="confirm"
      onClose={close}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      title={title}
      titleId={titleId}
      dataTestId={dataTestId}
      ownerDocument={ownerDocument}
      trapFocus
      initialFocusRef={inputRef}
      restoreFocusRef={restoreFocusRef}
    >
      <form className="flex flex-col gap-4.5 pt-3" onSubmit={handleSubmit}>
        <div>
          <FormField
            label={label}
            id={fieldId}
            errorId={errorId}
            error={
              visibleError !== null ? (
                <span
                  data-testid={inputTestId ? `${inputTestId}-error` : undefined}
                >
                  {visibleError}
                </span>
              ) : null
            }
            description={helperText ?? null}
          >
            <TextInput
              ref={inputRef}
              id={fieldId}
              density="settings"
              value={draft}
              placeholder={placeholder}
              maxLength={maxLength}
              readOnly={busy}
              onChange={(event) => {
                setDraft(event.target.value);
                setSubmittedSinceEdit(false);
              }}
              onKeyDown={handleKeyDown}
              aria-describedby={describedBy}
              aria-invalid={visibleError !== null ? true : undefined}
              data-testid={inputTestId}
              autoComplete="off"
              spellCheck={false}
            />
          </FormField>
        </div>
        {children}
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={close}
            disabled={busy}
            shortcut={formatChord(DISMISS_CHORD)}
            data-testid={cancelTestId}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={busy}
            aria-busy={busy}
            shortcut={busy ? undefined : formatChord(DIALOG_CONFIRM_CHORD)}
            data-testid={submitTestId}
          >
            {busy && (
              <LoadingSpinner
                className="shrink-0"
                dataTestId="rename-dialog-spinner"
                decorative
              />
            )}
            {submitLabel}
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}
