'use client';

import {
  useRef,
  type ClipboardEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { WarningIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Chip } from '../primitives/Chip';
import { TextInput } from '../primitives/Field';
import { FormField } from '../primitives/FormField';
import {
  EMAIL_RECIPIENT_MAX_LENGTH,
  isEmailRecipientValid,
} from './EmailRecipientInput';

const EMAIL_SEPARATORS = /[\s,;]+/;
const HAS_EMAIL_SEPARATOR = /[\s,;]/;

function emailKey(email: string): string {
  return email.trim().toLowerCase();
}

export function splitEmailAddresses(value: string): string[] {
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const part of value.split(EMAIL_SEPARATORS)) {
    const email = part.trim();
    if (email === '' || seen.has(emailKey(email))) continue;
    seen.add(emailKey(email));
    emails.push(email);
  }
  return emails;
}

export interface EmailChipsValue {
  readonly addresses: readonly string[];
  readonly draft: string;
}

export function addEmailAddresses(
  current: readonly string[],
  incoming: readonly string[],
  max: number = Number.POSITIVE_INFINITY,
): { readonly addresses: readonly string[]; readonly overflow: string[] } {
  const seen = new Set(current.map(emailKey));
  const addresses = [...current];
  const overflow: string[] = [];
  for (const email of incoming) {
    if (seen.has(emailKey(email))) continue;
    seen.add(emailKey(email));
    if (addresses.length >= max) overflow.push(email);
    else addresses.push(email);
  }
  return { addresses, overflow };
}

export function commitEmailDraft(
  value: EmailChipsValue,
  max?: number,
): EmailChipsValue {
  const { addresses, overflow } = addEmailAddresses(
    value.addresses,
    splitEmailAddresses(value.draft),
    max,
  );
  return { addresses, draft: overflow.join(', ') };
}

export function invalidEmailAddresses(
  addresses: readonly string[],
): readonly string[] {
  return addresses.filter((email) => !isEmailRecipientValid(email));
}

export interface EmailChipsInputCopy {
  readonly placeholder: string;
  readonly listLabel: string;
  readonly invalidOne: (email: string) => string;
  readonly invalidMany: (count: number) => string;
  readonly invalidChipHint: string;
  readonly limit: (max: number) => string;
}

const DEFAULT_COPY: EmailChipsInputCopy = {
  placeholder: 'name@example.com',
  listLabel: 'Email addresses',
  invalidOne: (email) => `${email} isn't an email address. Edit or remove it.`,
  invalidMany: (count) =>
    `${String(count)} entries aren't email addresses. Edit or remove them.`,
  invalidChipHint: 'Not an email address. Select it to edit.',
  limit: (max) => `Up to ${String(max)} at a time.`,
};

export interface EmailChipsInputProps {
  readonly label: ReactNode;
  readonly value: EmailChipsValue;
  readonly onChange: (next: EmailChipsValue) => void;
  readonly onSubmit?: (addresses: readonly string[]) => void;
  readonly max?: number;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly trailingAction?: ReactNode;
  readonly id?: string;
  readonly dataTestId?: string;
  readonly copy?: Partial<EmailChipsInputCopy>;
}

export function EmailChipsInput({
  label,
  value,
  onChange,
  onSubmit,
  max,
  description,
  disabled = false,
  trailingAction,
  id,
  dataTestId,
  copy: copyOverrides,
}: EmailChipsInputProps): JSX.Element {
  const copy = { ...DEFAULT_COPY, ...copyOverrides };
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { addresses, draft } = value;
  const invalid = invalidEmailAddresses(addresses);
  const atLimit = max !== undefined && addresses.length >= max;

  const commit = (typed: string, rest: string): void => {
    const { addresses: next, overflow } = addEmailAddresses(
      addresses,
      splitEmailAddresses(typed),
      max,
    );
    onChange({
      addresses: next,
      draft: [...overflow, rest].filter((part) => part !== '').join(', '),
    });
  };

  const removeAt = (index: number): void => {
    onChange({
      addresses: addresses.filter((_, at) => at !== index),
      draft,
    });
    inputRef.current?.focus();
  };

  const editAt = (index: number): void => {
    const email = addresses[index];
    if (email === undefined) return;
    const others = addresses.filter((_, at) => at !== index);
    const { addresses: next, overflow } = addEmailAddresses(
      others,
      splitEmailAddresses(draft),
      max,
    );
    onChange({ addresses: next, draft: [...overflow, email].join(', ') });
    inputRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const next = commitEmailDraft(value, max);
      onChange(next);
      if (
        onSubmit !== undefined &&
        next.addresses.length > 0 &&
        next.draft === '' &&
        invalidEmailAddresses(next.addresses).length === 0
      )
        onSubmit(next.addresses);
      return;
    }
    if (
      event.key === 'Backspace' &&
      draft === '' &&
      addresses.length > 0 &&
      event.currentTarget.selectionStart === 0 &&
      event.currentTarget.selectionEnd === 0
    ) {
      event.preventDefault();
      onChange({ addresses: addresses.slice(0, -1), draft });
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = event.clipboardData.getData('text');
    if (!HAS_EMAIL_SEPARATOR.test(pasted.trim())) return;
    event.preventDefault();
    const input = event.currentTarget;
    const start = input.selectionStart ?? draft.length;
    const end = input.selectionEnd ?? draft.length;
    commit(`${draft.slice(0, start)} ${pasted} ${draft.slice(end)}`, '');
  };

  const error =
    invalid.length === 0 ? undefined : (
      <span
        className={REPLAY_BLOCK_CLASS}
        data-testid={
          dataTestId === undefined ? undefined : `${dataTestId}-error`
        }
      >
        {invalid.length === 1
          ? copy.invalidOne(invalid[0] ?? '')
          : copy.invalidMany(invalid.length)}
      </span>
    );
  const showLimit = max !== undefined && atLimit && draft.trim() !== '';
  const help =
    description === undefined && !showLimit ? undefined : (
      <>
        {showLimit && max !== undefined && (
          <span
            className="block"
            data-testid={
              dataTestId === undefined ? undefined : `${dataTestId}-limit`
            }
          >
            {copy.limit(max)}
          </span>
        )}
        {description !== undefined && (
          <span className="block">{description}</span>
        )}
      </>
    );

  return (
    <FormField
      {...(id === undefined ? {} : { id })}
      label={label}
      description={help}
      error={error}
    >
      {(control) => (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <TextInput
                {...control}
                ref={inputRef}
                type="text"
                inputMode="email"
                autoComplete="off"
                spellCheck={false}
                value={draft}
                maxLength={EMAIL_RECIPIENT_MAX_LENGTH}
                placeholder={copy.placeholder}
                disabled={disabled}
                data-testid={dataTestId}
                onChange={(event): void => {
                  const typed = event.target.value;
                  if (!HAS_EMAIL_SEPARATOR.test(typed)) {
                    onChange({ addresses, draft: typed });
                    return;
                  }
                  const parts = typed.split(EMAIL_SEPARATORS);
                  const rest = parts.pop() ?? '';
                  commit(parts.join(' '), rest);
                }}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                onBlur={(): void => {
                  if (draft.trim() !== '')
                    onChange(commitEmailDraft(value, max));
                }}
              />
            </div>
            {trailingAction}
          </div>
          {addresses.length > 0 && (
            <ul
              aria-label={copy.listLabel}
              className="flex min-w-0 flex-wrap gap-1"
            >
              {addresses.map((email, index) => {
                const valid = isEmailRecipientValid(email);
                return (
                  <li key={emailKey(email)} className="flex min-w-0 max-w-full">
                    <Chip
                      {...(valid
                        ? {}
                        : {
                            icon: WarningIcon,
                            onClick: (): void => editAt(index),
                            title: copy.invalidChipHint,
                          })}
                      onRemove={(): void => removeAt(index)}
                      removeLabel={`Remove ${email}`}
                      disabled={disabled}
                      data-testid={
                        dataTestId === undefined
                          ? undefined
                          : `${dataTestId}-chip`
                      }
                      removeTestId={
                        dataTestId === undefined
                          ? undefined
                          : `${dataTestId}-chip-remove`
                      }
                    >
                      <span
                        className={REPLAY_BLOCK_CLASS}
                        data-invalid={valid ? undefined : 'true'}
                      >
                        {email}
                      </span>
                    </Chip>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </FormField>
  );
}
