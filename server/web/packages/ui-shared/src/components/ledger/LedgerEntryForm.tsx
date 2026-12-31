'use client';

import {
  useEffect,
  useId,
  useRef,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  LedgerFileRef,
  LedgerPublicEntryType,
  LedgerStatus,
} from '@canopy/protocol/canopy-core';
import { countLedgerCodePoints } from '../../lib/ledger-display';
import { Button } from '../../primitives/Button';
import { TextArea, TextInput } from '../../primitives/Field';
import { Fieldset } from '../../primitives/Fieldset';
import { FORM_FIELD_LABEL_CLASS, FormField } from '../../primitives/FormField';
import { Notice } from '../../primitives/Notice';
import { LedgerEntryTypePicker } from './LedgerEntryTypePicker';
import { LedgerStatusControl } from './LedgerStatusControl';
import { Heading } from '../../primitives/Heading';
import { useMediaQuery } from '../../primitives/useMediaQuery';

export const LEDGER_FORM_LIMITS = {
  title: 100,
  content: 1_000,
  highlight: 100,
  highlights: 5,
  referenceFiles: 25,
} as const;

export interface LedgerEntryFormValue {
  readonly type: LedgerPublicEntryType;
  readonly title: string;
  readonly content: string;
  readonly highlights: readonly string[];
  readonly referenceFiles: readonly LedgerFileRef[];
  readonly status: LedgerStatus;
}

export interface LedgerEntryFormProps {
  value: LedgerEntryFormValue;
  correctionOf: { readonly title: string } | null;
  saving: boolean;
  problem: string | null;
  targetControl?: ReactNode;
  ownerControl?: (labelId: string) => ReactNode;
  saveBlockedReason?: string | null;
  autoFocusContent?: boolean;
  fileSearch?: ReactNode;
  referencesFiles?: boolean;
  onChange: (patch: Partial<LedgerEntryFormValue>) => void;
  onSave: () => void;
  onDiscard: () => void;
}

function Counter({
  value,
  limit,
  id,
}: {
  value: string;
  limit: number;
  id: string;
}): JSX.Element {
  const count = countLedgerCodePoints(value);
  return (
    <span
      id={id}
      className={`text-2xs tabular-nums ${count > limit ? 'fg-destructive' : 'fg-tertiary'}`}
    >
      {`${count}/${limit}`}
    </span>
  );
}

function fileLabel(file: LedgerFileRef): string {
  return file.startLine === undefined
    ? file.path
    : `${file.path}:${file.startLine}`;
}

function withLine(file: LedgerFileRef, text: string): LedgerFileRef {
  const line = Number.parseInt(text, 10);
  return Number.isSafeInteger(line) && line >= 1
    ? { ...file, startLine: line }
    : { rootId: file.rootId, path: file.path };
}

export function LedgerEntryForm({
  value,
  correctionOf,
  saving,
  problem,
  targetControl,
  ownerControl,
  saveBlockedReason = null,
  autoFocusContent = true,
  fileSearch,
  referencesFiles = true,
  onChange,
  onSave,
  onDiscard,
}: LedgerEntryFormProps): JSX.Element {
  const id = useId();
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const shouldFocusContentOnMount = useRef(autoFocusContent && !coarsePointer);
  useEffect(() => {
    if (shouldFocusContentOnMount.current) contentRef.current?.focus();
  }, []);

  const highlightsRef = useRef<HTMLFieldSetElement>(null);
  const filesRef = useRef<HTMLFieldSetElement>(null);
  const focusAfterRemove = useRef<{
    group: RefObject<HTMLFieldSetElement | null>;
    index: number;
  } | null>(null);
  useEffect(() => {
    const pending = focusAfterRemove.current;
    if (pending === null) return;
    focusAfterRemove.current = null;
    const group = pending.group.current;
    if (group === null) return;
    const removes = group.querySelectorAll<HTMLElement>('[data-ledger-remove]');
    const target =
      removes[Math.min(pending.index, removes.length - 1)] ??
      group.querySelector<HTMLElement>('button, input');
    target?.focus();
  }, [value.highlights, value.referenceFiles]);

  const onContentKeyDown = (
    event: KeyboardEvent<HTMLTextAreaElement>,
  ): void => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  };

  const titleCount = countLedgerCodePoints(value.title);
  const contentCount = countLedgerCodePoints(value.content);
  const complete = value.content.trim().length > 0;
  const withinLimits =
    titleCount <= LEDGER_FORM_LIMITS.title &&
    contentCount <= LEDGER_FORM_LIMITS.content &&
    value.highlights.every(
      (highlight) =>
        countLedgerCodePoints(highlight) <= LEDGER_FORM_LIMITS.highlight,
    );
  const canSave =
    complete && withinLimits && !saving && saveBlockedReason === null;
  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (canSave) onSave();
  };
  return (
    <form
      data-testid="ledger-entry-form"
      aria-labelledby={`${id}-heading`}
      onSubmit={onSubmit}
      className="flex min-w-0 flex-col gap-4"
    >
      <header className="flex flex-col gap-1">
        <Heading level={2} variant="title" id={`${id}-heading`}>
          {correctionOf === null ? 'New entry' : 'Correction'}
        </Heading>
        <p
          className="text-2xs fg-tertiary"
          data-testid="ledger-entry-form-author"
        >
          {correctionOf === null
            ? 'Added by you'
            : `Added by you. Corrects "${correctionOf.title}", which stays as it is.`}
        </p>
      </header>
      {problem !== null && (
        <Notice
          errorSource="ledger-entry-form-problem"
          intent="destructive"
          data-testid="ledger-entry-form-problem"
        >
          {problem}
        </Notice>
      )}
      {targetControl}
      <div className="grid grid-cols-2 gap-3">
        <div className="min-w-0">
          <FormField
            id={`${id}-type`}
            label={<span id={`${id}-type-label`}>Type</span>}
          >
            {(control) => (
              <LedgerEntryTypePicker
                id={control.id}
                labelId={`${id}-type-label`}
                value={value.type}
                disabled={saving}
                onChange={(type) => onChange({ type })}
              />
            )}
          </FormField>
        </div>
        <div className="min-w-0">
          <FormField
            id={`${id}-status`}
            label={<span id={`${id}-status-label`}>Status</span>}
          >
            {(control) => (
              <LedgerStatusControl
                variant="field"
                id={control.id}
                labelId={`${id}-status-label`}
                status={value.status}
                saving={saving}
                onChange={(status) => onChange({ status })}
                data-testid="ledger-entry-form-status"
              />
            )}
          </FormField>
        </div>
      </div>
      <FormField
        id={`${id}-title`}
        label={
          <>
            Title <span className="fg-tertiary">(optional)</span>
          </>
        }
        description={
          <span className="flex justify-end">
            <Counter
              id={`${id}-title-count`}
              value={value.title}
              limit={LEDGER_FORM_LIMITS.title}
            />
          </span>
        }
      >
        {(control) => (
          <TextInput
            {...control}
            value={value.title}
            readOnly={saving}
            data-testid="ledger-entry-form-title"
            onChange={(event) => onChange({ title: event.target.value })}
          />
        )}
      </FormField>
      <FormField
        id={`${id}-content`}
        label="Content"
        description={
          <span className="flex justify-end">
            <Counter
              id={`${id}-content-count`}
              value={value.content}
              limit={LEDGER_FORM_LIMITS.content}
            />
          </span>
        }
      >
        {(control) => (
          <TextArea
            {...control}
            ref={contentRef}
            value={value.content}
            readOnly={saving}
            rows={5}
            data-testid="ledger-entry-form-content"
            onKeyDown={onContentKeyDown}
            onChange={(event) => onChange({ content: event.target.value })}
          />
        )}
      </FormField>
      {ownerControl !== undefined && (
        <FormField
          id={`${id}-owner-picker`}
          label={<span id={`${id}-owner`}>Owner</span>}
        >
          {() => ownerControl(`${id}-owner`)}
        </FormField>
      )}
      <Fieldset
        ref={highlightsRef}
        gap="control"
        legend={
          <span className={FORM_FIELD_LABEL_CLASS}>
            Highlights <span className="fg-tertiary">(optional)</span>
          </span>
        }
      >
        {value.highlights.map((highlight, index) => (
          <div key={index} className="flex items-center gap-2">
            <TextInput
              aria-label={`Highlight ${index + 1}`}
              value={highlight}
              readOnly={saving}
              data-testid="ledger-entry-form-highlight"
              onChange={(event) =>
                onChange({
                  highlights: value.highlights.map((existing, position) =>
                    position === index ? event.target.value : existing,
                  ),
                })
              }
              className="min-w-0 flex-1"
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove highlight ${index + 1}`}
              disabled={saving}
              data-ledger-remove
              onClick={() => {
                focusAfterRemove.current = { group: highlightsRef, index };
                onChange({
                  highlights: value.highlights.filter(
                    (_existing, position) => position !== index,
                  ),
                });
              }}
            >
              Remove
            </Button>
          </div>
        ))}
        {value.highlights.length < LEDGER_FORM_LIMITS.highlights && (
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              data-testid="ledger-entry-form-add-highlight"
              onClick={() =>
                onChange({ highlights: [...value.highlights, ''] })
              }
            >
              Add highlight
            </Button>
          </div>
        )}
      </Fieldset>
      {referencesFiles && (
        <Fieldset
          ref={filesRef}
          gap="control"
          legend={
            <span className={FORM_FIELD_LABEL_CLASS}>
              Files <span className="fg-tertiary">(optional)</span>
            </span>
          }
        >
          {value.referenceFiles.map((file, index) => (
            <div
              key={`${file.rootId}:${file.path}`}
              data-testid="ledger-entry-form-file"
              className="flex min-w-0 items-center gap-2"
            >
              <span
                className="min-w-0 flex-1 truncate font-mono text-xs fg-primary"
                title={fileLabel(file)}
              >
                {file.path}
              </span>
              <TextInput
                aria-label={`Line in ${file.path} (optional)`}
                inputMode="numeric"
                placeholder="Line"
                readOnly={saving}
                value={
                  file.startLine === undefined ? '' : String(file.startLine)
                }
                onChange={(event) =>
                  onChange({
                    referenceFiles: value.referenceFiles.map(
                      (existing, position) =>
                        position === index
                          ? withLine(existing, event.target.value)
                          : existing,
                    ),
                  })
                }
                className="w-16"
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Remove ${file.path}`}
                disabled={saving}
                data-ledger-remove
                onClick={() => {
                  focusAfterRemove.current = { group: filesRef, index };
                  onChange({
                    referenceFiles: value.referenceFiles.filter(
                      (_existing, position) => position !== index,
                    ),
                  });
                }}
              >
                Remove
              </Button>
            </div>
          ))}
          {value.referenceFiles.length < LEDGER_FORM_LIMITS.referenceFiles &&
            fileSearch}
        </Fieldset>
      )}
      <div className="flex items-center justify-end gap-2">
        {saveBlockedReason !== null && (
          <p
            id={`${id}-save-blocked`}
            data-testid="ledger-entry-form-save-blocked"
            className="mr-auto text-2xs fg-tertiary"
          >
            {saveBlockedReason}
          </p>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving}
          data-testid="ledger-entry-form-discard"
          onClick={onDiscard}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={!canSave}
          aria-describedby={
            saveBlockedReason === null ? undefined : `${id}-save-blocked`
          }
          data-testid="ledger-entry-form-save"
        >
          {saving ? 'Saving…' : 'Save entry'}
        </Button>
      </div>
    </form>
  );
}
