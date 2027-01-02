'use client';

import type { JSX } from 'react';
import { Button, Stack } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { PipelineInputField } from '../PipelineInputField';
import {
  ownInput,
  workflowInputEmptyOverride,
  workflowInputShown,
  workflowInputText,
  workflowInputValueFits,
  type WorkflowInputSpec,
  type WorkflowInputValue,
} from './run-workflow-setup';

export function WorkflowInputFields({
  declared,
  values,
  drafts,
  typed = {},
  problems,
  onType,
  onUseDefault,
  readonly,
  testId,
}: {
  readonly declared: readonly WorkflowInputSpec[];
  readonly values: Readonly<Record<string, WorkflowInputValue>>;
  readonly drafts: Readonly<Record<string, string>>;
  readonly typed?: Readonly<Record<string, string>>;
  readonly problems: Readonly<Record<string, string>>;
  readonly onType: (input: WorkflowInputSpec, text: string) => void;
  readonly onUseDefault: (input: WorkflowInputSpec) => void;
  readonly readonly: boolean;
  readonly testId: string;
}): JSX.Element {
  return (
    <Stack gap="section" data-testid={testId}>
      {declared.map((input, index) => {
        const stored = ownInput(values, input.name);
        const fits =
          stored === undefined || workflowInputValueFits(input, stored);
        const draft = ownInput(drafts, input.name);
        const typedText = ownInput(typed, input.name);
        const emptyOverride =
          draft === undefined && workflowInputEmptyOverride(input, stored);
        return (
          <div
            key={input.name}
            className="flex flex-col gap-1"
            data-workflow-field-unsaved={draft !== undefined ? '' : undefined}
          >
            <PipelineInputField
              name={input.name}
              definition={{
                description: input.description,
                required:
                  input.required === true &&
                  (input.defaultText === undefined || input.defaultText === ''),
                type: input.type === 'json' ? 'string' : input.type,
                options:
                  input.options === undefined ? undefined : [...input.options],
                min: input.min,
                max: input.max,
              }}
              value={
                draft ??
                typedText ??
                (fits ? workflowInputShown(input, stored) : '')
              }
              error={ownInput(problems, input.name)}
              onChange={(text): void => onType(input, text)}
              disabled={readonly}
              protectAuthored
              numberAsText
              dataTestId={`${testId}-${String(index)}`}
              multiline={input.type === 'json' || input.type === 'string'}
              description={
                emptyOverride ? (
                  'Set to empty text, which the workflow gets instead of its default.'
                ) : !fits &&
                  stored !== undefined &&
                  workflowInputText(stored) === '' ? (
                  'Set to empty text, which this input doesn’t take. Set a value to replace it.'
                ) : !fits && stored !== undefined ? (
                  <>
                    Set to{' '}
                    <span className={REPLAY_BLOCK_CLASS}>
                      {workflowInputText(stored)}
                    </span>
                    , which this input doesn’t take. Set a value to replace it.
                  </>
                ) : input.required === true &&
                  (input.defaultText === undefined ||
                    input.defaultText === '') &&
                  stored === undefined &&
                  draft === undefined ? (
                  'This workflow needs a value here.'
                ) : input.defaultText !== undefined &&
                  input.defaultText !== '' ? (
                  <>
                    Blank uses its default,{' '}
                    <span className={REPLAY_BLOCK_CLASS}>
                      {input.defaultText}
                    </span>
                    .
                  </>
                ) : undefined
              }
            />
            {draft === undefined &&
            stored !== undefined &&
            (emptyOverride || !fits) ? (
              <Button
                className="self-start"
                variant="ghost"
                size="compact"
                disabled={readonly}
                data-testid={`${testId}-${String(index)}-default`}
                onClick={(): void => onUseDefault(input)}
              >
                Use the default
              </Button>
            ) : null}
          </div>
        );
      })}
    </Stack>
  );
}
