'use client';

/**
 * One declared pipeline input as a form control (CAN-3019): New Task's
 * `task_ready` mode and the Plans card's `plan_ready` dispatch dialog in the
 * Portal, and the web Workflows page's cloud Run dialog (CAN-6341). Each
 * control keeps its `aria-label`, so `[aria-label="..."]` queries resolve.
 */
import { useId, type JSX, type ReactNode } from 'react';
import type { RemoteControlPipelineInputDefinition } from '@canopy/protocol/remote-control/shell';
import {
  FormField,
  Select,
  TextArea,
  TextInput,
  type SelectOption,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  PIPELINE_PROJECT_INPUT_LABEL,
  PipelineProjectSelect,
  usePipelineProjectEntries,
} from './PipelineProjectSelect';

export interface PipelineInputFieldProps {
  name: string;
  definition: RemoteControlPipelineInputDefinition;
  value: string;
  error?: string;
  onChange: (value: string) => void;
  /** Help text under the control (the Designer's notes about the value). */
  description?: ReactNode;
  disabled?: boolean;
  dataTestId?: string;
  /**
   * The label and choices are authored content: replay blocks them, and
   * choices are chosen by their place, since option values are recorded.
   */
  protectAuthored?: boolean;
  /** Text that may hold line breaks: a box of several lines. */
  multiline?: boolean;
  /** A number typed in a text box, so unfinished text is never read as empty. */
  numberAsText?: boolean;
}

function emptyOption(
  definition: RemoteControlPipelineInputDefinition,
): SelectOption {
  return {
    value: '',
    label: definition.required ? 'Select…' : 'Use default',
    disabled: definition.required === true,
  };
}

function selectOptions(
  definition: RemoteControlPipelineInputDefinition,
  type: string,
): readonly SelectOption[] {
  const values =
    type === 'boolean'
      ? [
          { value: 'true', label: 'True' },
          { value: 'false', label: 'False' },
        ]
      : (definition.options ?? []).map((option) => ({
          value: option,
          label: option,
        }));
  return [emptyOption(definition), ...values];
}

const CHOICE = 'choice:';

function choiceIndex(
  definition: RemoteControlPipelineInputDefinition,
  value: string,
): number {
  return (definition.options ?? []).indexOf(value);
}

export function PipelineInputField({
  name,
  definition,
  value,
  error,
  onChange,
  description,
  disabled,
  dataTestId,
  protectAuthored = false,
  multiline = false,
  numberAsText = false,
}: PipelineInputFieldProps): JSX.Element {
  const id = useId();
  const errorId = `${id}-error`;
  const type = definition.type ?? 'string';
  const projectInput =
    type === 'string' && definition['hint-picker'] === 'project';
  const label =
    definition.description ||
    (projectInput ? PIPELINE_PROJECT_INPUT_LABEL : name);
  const invalid = error ? true : undefined;
  const describedBy = error ? errorId : undefined;
  const positional = protectAuthored && type === 'choice';
  // An authored label is blocked in replay, so the control is named by the
  // label element rather than a copy of its text.
  const labelId = `${id}-label`;
  // `null` (no list, or no project fits) keeps the text box.
  const projectEntries = usePipelineProjectEntries(projectInput, {
    value,
    required: definition.required === true,
  });
  return (
    <FormField
      label={
        protectAuthored ? (
          <>
            <span className={REPLAY_BLOCK_CLASS}>{label}</span>
            {definition.required ? ' *' : ''}
          </>
        ) : (
          `${label}${definition.required ? ' *' : ''}`
        )
      }
      id={id}
      labelId={protectAuthored ? labelId : undefined}
      description={description}
      // A refusal can name the input, which is authored.
      error={
        protectAuthored && error ? (
          <span className={REPLAY_BLOCK_CLASS}>{error}</span>
        ) : (
          error
        )
      }
      errorId={errorId}
    >
      {projectInput && projectEntries !== null ? (
        <PipelineProjectSelect
          id={id}
          aria-label={protectAuthored ? undefined : label}
          aria-labelledby={protectAuthored ? labelId : undefined}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          entries={projectEntries}
          value={value}
          onChange={onChange}
          disabled={disabled}
          data-testid={dataTestId}
        />
      ) : type === 'choice' || type === 'boolean' ? (
        <Select
          id={id}
          aria-label={protectAuthored ? undefined : label}
          aria-labelledby={protectAuthored ? labelId : undefined}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          options={
            positional
              ? selectOptions(definition, type).map((option, index) => ({
                  ...option,
                  value: option.value === '' ? '' : `${CHOICE}${String(index)}`,
                }))
              : selectOptions(definition, type)
          }
          value={
            positional
              ? choiceIndex(definition, value) < 0
                ? ''
                : `${CHOICE}${String(choiceIndex(definition, value) + 1)}`
              : value
          }
          onValueChange={(next): void =>
            onChange(
              positional && next.startsWith(CHOICE)
                ? (definition.options?.[
                    Number(next.slice(CHOICE.length)) - 1
                  ] ?? '')
                : next,
            )
          }
          blockLabelsInReplay={positional}
          disabled={disabled}
          data-testid={dataTestId}
        />
      ) : multiline && type !== 'number' ? (
        <TextArea
          id={id}
          aria-label={protectAuthored ? undefined : label}
          aria-labelledby={protectAuthored ? labelId : undefined}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          rows={3}
          mono
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          data-testid={dataTestId}
        />
      ) : (
        <TextInput
          id={id}
          aria-label={protectAuthored ? undefined : label}
          aria-labelledby={protectAuthored ? labelId : undefined}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          // A number box reports unfinished text (`1e`) as empty, which
          // would read as clearing it: typed as text, the raw text waits.
          type={type === 'number' && !numberAsText ? 'number' : 'text'}
          // Only the Designer's text box: a number box keeps its own keypad.
          inputMode={type === 'number' && numberAsText ? 'decimal' : undefined}
          min={definition.min}
          max={definition.max}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          data-testid={dataTestId}
        />
      )}
    </FormField>
  );
}
