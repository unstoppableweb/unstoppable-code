'use client';

import { type JSX } from 'react';
import {
  Button,
  ChoiceField,
  Divider,
  FieldError,
  FormField,
  Select,
  Stack,
  TextArea,
  TextInput,
} from '@canopy/ui-shared/components';
import { CloseIcon, PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  EMPTY_REQUEST_INPUT_ROW,
  REQUEST_INPUT_TYPES,
  type RequestInputRow,
  type RequestInputType,
} from './request-input-setup';

const NO_DEFAULT = '__none__';
const CHOICE_PREFIX = 'choice:';

function isType(value: string): value is RequestInputType {
  return REQUEST_INPUT_TYPES.some((type) => type.value === value);
}

/**
 * Ask for input's fields as rows (CAN-7836 phase 05b): one block per field
 * the step pauses for, with its key, label, type and the settings its type
 * takes. Each change hands every row back; `problems` says why a row can't
 * be written yet.
 */
export function RequestInputRows({
  rows,
  problems,
  onRowsChange,
  readonly,
  testId,
}: {
  readonly rows: readonly RequestInputRow[];
  readonly problems: readonly (string | null)[];
  readonly onRowsChange: (rows: readonly RequestInputRow[]) => void;
  readonly readonly: boolean;
  readonly testId: string;
}): JSX.Element {
  const change = (index: number, patch: Partial<RequestInputRow>): void =>
    onRowsChange(
      rows.map((row, at) => (at === index ? { ...row, ...patch } : row)),
    );
  return (
    <Stack gap="section" data-testid={testId}>
      {rows.map((row, index) => {
        const name = String(index + 1);
        const problem = problems[index] ?? null;
        const choices = row.optionsText
          .split('\n')
          .filter((line) => line !== '');
        return (
          <div
            // Rows have no identity but their place.
            key={name}
            className="flex flex-col gap-3"
            data-testid={`${testId}-row`}
          >
            {index > 0 ? <Divider /> : null}
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <FormField label="Key">
                  {(control) => (
                    <TextInput
                      {...control}
                      mono
                      aria-label={`Key ${name}`}
                      value={row.key}
                      placeholder="approved"
                      disabled={readonly}
                      onChange={(event): void =>
                        change(index, { key: event.target.value })
                      }
                    />
                  )}
                </FormField>
              </div>
              <div className="min-w-0 flex-1">
                <FormField label="Type">
                  {(control) => (
                    <Select
                      {...control}
                      aria-label={`Type ${name}`}
                      value={row.type}
                      disabled={readonly}
                      options={REQUEST_INPUT_TYPES}
                      onValueChange={(next): void => {
                        if (!isType(next) || next === row.type) return;
                        // A default of another type doesn't carry over.
                        change(index, { type: next, defaultText: '' });
                      }}
                    />
                  )}
                </FormField>
              </div>
              <Button
                variant="ghost"
                size="compact"
                aria-label={`Remove input ${name}`}
                disabled={readonly}
                onClick={(): void =>
                  onRowsChange(rows.filter((_, at) => at !== index))
                }
              >
                <CloseIcon size="sm" aria-hidden="true" />
              </Button>
            </div>
            <FormField label="Label">
              {(control) => (
                <TextInput
                  {...control}
                  aria-label={`Label ${name}`}
                  value={row.label}
                  placeholder="Approve the release?"
                  disabled={readonly}
                  onChange={(event): void =>
                    change(index, { label: event.target.value })
                  }
                />
              )}
            </FormField>
            <FormField label="Description (optional)">
              {(control) => (
                <TextInput
                  {...control}
                  aria-label={`Description ${name}`}
                  value={row.description}
                  disabled={readonly}
                  onChange={(event): void =>
                    change(index, { description: event.target.value })
                  }
                />
              )}
            </FormField>
            {row.type === 'choice' ? (
              <FormField label="Choices" description="One per line.">
                {(control) => (
                  <TextArea
                    {...control}
                    rows={3}
                    aria-label={`Choices ${name}`}
                    value={row.optionsText}
                    disabled={readonly}
                    onChange={(event): void =>
                      change(index, { optionsText: event.target.value })
                    }
                  />
                )}
              </FormField>
            ) : null}
            {row.type === 'number' ? (
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <FormField label="Minimum (optional)">
                    {(control) => (
                      <TextInput
                        {...control}
                        mono
                        inputMode="decimal"
                        aria-label={`Minimum ${name}`}
                        value={row.minText}
                        disabled={readonly}
                        onChange={(event): void =>
                          change(index, { minText: event.target.value })
                        }
                      />
                    )}
                  </FormField>
                </div>
                <div className="min-w-0 flex-1">
                  <FormField label="Maximum (optional)">
                    {(control) => (
                      <TextInput
                        {...control}
                        mono
                        inputMode="decimal"
                        aria-label={`Maximum ${name}`}
                        value={row.maxText}
                        disabled={readonly}
                        onChange={(event): void =>
                          change(index, { maxText: event.target.value })
                        }
                      />
                    )}
                  </FormField>
                </div>
              </div>
            ) : null}
            <FormField label="Default (optional)">
              {(control) =>
                row.type === 'boolean' || row.type === 'choice' ? (
                  <Select
                    {...control}
                    aria-label={`Default ${name}`}
                    value={
                      row.defaultText === ''
                        ? NO_DEFAULT
                        : row.type === 'boolean'
                          ? row.defaultText
                          : choices.includes(row.defaultText)
                            ? `${CHOICE_PREFIX}${String(choices.indexOf(row.defaultText))}`
                            : NO_DEFAULT
                    }
                    disabled={readonly}
                    // Choices are authored: replay blocks their labels, and
                    // they're chosen by their place (option values are
                    // recorded).
                    blockLabelsInReplay={row.type === 'choice'}
                    options={[
                      { value: NO_DEFAULT, label: 'No default' },
                      ...(row.type === 'boolean'
                        ? [
                            { value: 'true', label: 'Yes' },
                            { value: 'false', label: 'No' },
                          ]
                        : choices.map((choice, at) => ({
                            value: `${CHOICE_PREFIX}${String(at)}`,
                            label: choice,
                          }))),
                    ]}
                    onValueChange={(next): void =>
                      change(index, {
                        defaultText:
                          next === NO_DEFAULT
                            ? ''
                            : next.startsWith(CHOICE_PREFIX)
                              ? (choices[
                                  Number(next.slice(CHOICE_PREFIX.length))
                                ] ?? '')
                              : next,
                      })
                    }
                  />
                ) : (
                  <TextInput
                    {...control}
                    mono={row.type === 'number'}
                    inputMode={row.type === 'number' ? 'decimal' : undefined}
                    aria-label={`Default ${name}`}
                    value={row.defaultText}
                    disabled={readonly}
                    onChange={(event): void =>
                      change(index, { defaultText: event.target.value })
                    }
                  />
                )
              }
            </FormField>
            <div className="flex flex-wrap gap-4">
              <ChoiceField
                label="Required"
                aria-label={`Required ${name}`}
                checked={row.required}
                disabled={readonly}
                onChange={(event): void =>
                  change(index, { required: event.target.checked })
                }
              />
              {row.type === 'string' ? (
                <ChoiceField
                  label="Several lines"
                  aria-label={`Several lines ${name}`}
                  checked={row.multiline}
                  disabled={readonly}
                  onChange={(event): void =>
                    change(index, { multiline: event.target.checked })
                  }
                />
              ) : null}
            </div>
            {problem !== null ? (
              <FieldError id={`${testId}-row-${name}-error`}>
                <span className={REPLAY_BLOCK_CLASS}>{problem}</span>
              </FieldError>
            ) : null}
          </div>
        );
      })}
      <Button
        className="self-start"
        variant="ghost"
        size="compact"
        disabled={readonly}
        data-testid={`${testId}-add`}
        onClick={(): void => onRowsChange([...rows, EMPTY_REQUEST_INPUT_ROW])}
      >
        <PlusIcon size="sm" aria-hidden="true" />
        Add input
      </Button>
    </Stack>
  );
}
