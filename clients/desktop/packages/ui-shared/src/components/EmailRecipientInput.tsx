import { type JSX, useId, useState } from 'react';
import { TextInput } from '../primitives/Field';
import { FormField } from '../primitives/FormField';

export const EMAIL_RECIPIENT_MAX_LENGTH = 256;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isEmailRecipientValid(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= EMAIL_RECIPIENT_MAX_LENGTH &&
    EMAIL_SHAPE.test(trimmed)
  );
}

export interface EmailRecipientInputProps {
  label: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  description?: string;
  helperText?: string;
  invalidMessage?: string;
  disabled?: boolean;
  dataTestId?: string;
}

export function EmailRecipientInput({
  label,
  value,
  onChange,
  onSubmit,
  placeholder = 'name@example.com',
  description,
  helperText,
  invalidMessage = 'Enter a valid email address.',
  disabled = false,
  dataTestId,
}: EmailRecipientInputProps): JSX.Element {
  const inputId = useId();
  const [validationRevealed, setValidationRevealed] = useState(false);
  const showInvalid =
    validationRevealed && value.trim() !== '' && !isEmailRecipientValid(value);
  const hasDescription = description !== undefined && description !== '';
  const showHelper =
    !showInvalid && helperText !== undefined && helperText !== '';
  const help =
    hasDescription || showHelper ? (
      <>
        {hasDescription ? (
          <span
            className="block"
            data-testid={dataTestId ? `${dataTestId}-description` : undefined}
          >
            {description}
          </span>
        ) : null}
        {showHelper ? <span className="block">{helperText}</span> : null}
      </>
    ) : undefined;
  return (
    <FormField
      id={inputId}
      label={label}
      description={help}
      error={
        showInvalid ? (
          <span data-testid={dataTestId ? `${dataTestId}-error` : undefined}>
            {invalidMessage}
          </span>
        ) : undefined
      }
    >
      {(control) => (
        <TextInput
          {...control}
          type="email"
          inputMode="email"
          autoComplete="off"
          spellCheck={false}
          value={value}
          maxLength={EMAIL_RECIPIENT_MAX_LENGTH}
          onChange={(event) => {
            setValidationRevealed(false);
            onChange(event.target.value);
          }}
          onBlur={() => setValidationRevealed(true)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            if (!isEmailRecipientValid(value)) {
              setValidationRevealed(true);
              if (onSubmit) event.preventDefault();
              return;
            }
            if (!onSubmit) return;
            event.preventDefault();
            onSubmit();
          }}
          placeholder={placeholder}
          disabled={disabled}
          aria-invalid={showInvalid}
          data-testid={dataTestId}
        />
      )}
    </FormField>
  );
}
