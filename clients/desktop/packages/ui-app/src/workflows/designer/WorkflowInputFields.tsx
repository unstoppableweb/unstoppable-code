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

/**
 * The chosen workflow's declared inputs as the run form's own fields
 * (CAN-7836 phase 05b): text, a number, true or false, one of its choices,
 * or JSON as text. Blank leaves the input out, so the workflow's own
 * default applies.
 */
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
  /** Text typed that isn't written yet, by input name. */
  readonly drafts: Readonly<Record<string, string>>;
  /** Text typed for a value it wrote (`2.50` for 2.5), shown as typed. */
  readonly typed?: Readonly<Record<string, string>>;
  readonly problems: Readonly<Record<string, string>>;
  readonly onType: (input: WorkflowInputSpec, text: string) => void;
  /** Removes the input's stored value, so the workflow's default applies. */
  readonly onUseDefault: (input: WorkflowInputSpec) => void;
  readonly readonly: boolean;
  readonly testId: string;
}): JSX.Element {
  return (
    <Stack gap="section" data-testid={testId}>
      {declared.map((input, index) => {
        // Own entries only: an input may be named `toString`.
        const stored = ownInput(values, input.name);
        const fits =
          stored === undefined || workflowInputValueFits(input, stored);
        const draft = ownInput(drafts, input.name);
        const typedText = ownInput(typed, input.name);
        // Stored empty text is a value of its own, not the default.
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
                // With a default, blank runs it: the input needs no value
                // here, so its override can be cleared.
                required:
                  input.required === true &&
                  (input.defaultText === undefined || input.defaultText === ''),
                // JSON is typed as text.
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
              // A workflow's choices are authored.
              protectAuthored
              numberAsText
              // By place: an input's name is authored.
              dataTestId={`${testId}-${String(index)}`}
              // JSON and text take several lines: a one-line box drops the
              // line breaks pasted into it, and text inputs take them.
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
                    Set to {/* Authored: never recorded. */}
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
                  // The run would stop without one: the workflow has no
                  // default for it.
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
            {/* A stored value the child gets instead of its default: empty
                text, or one the run would refuse (blank JSON). */}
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
