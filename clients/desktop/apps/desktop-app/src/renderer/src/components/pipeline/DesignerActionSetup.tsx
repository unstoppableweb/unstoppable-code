import { useId, useState, type JSX, type ReactNode } from 'react';
import type {
  Pipeline,
  PipelineScalar,
} from '@canopy/execution-engine/types/pipeline';
import { FieldError, Stack } from '@canopy/ui-shared/components';
import {
  ActionSetup,
  actionSetupEditedInputs,
  actionSetupMoreInputs,
  isLatestSetupStep,
  readActionSetupValue,
  isWorkflowInputExpression,
  mergeMoreInputs,
  type ActionSetupSpec,
} from '@canopy/ui-app/workflows';
import { validatePauseInputRequest } from '@canopy/pipeline-interop/pause-input-validation';
import { designerAgentHarness } from '@/lib/designerAgentHarness';
import { DesignerModelChoice } from './DesignerModelChoice';
import { KeyValueEditor } from './shared/KeyValueEditor';

/**
 * Setup for an action whose inputs are plain values in the desktop Designer
 * (CAN-7836 phase 05): the shared form for its spec, with the desktop model
 * picker and today's key/value editor for More inputs.
 */
export function DesignerActionSetup({
  spec,
  pipeline,
  step,
  inputs,
  onInputsChange,
  readonly,
  action,
  extra,
}: {
  readonly spec: ActionSetupSpec;
  readonly pipeline: Pipeline;
  /** The step being set up, as it is now: drafts belong to it. */
  readonly step: object;
  readonly inputs: Record<string, PipelineScalar>;
  readonly onInputsChange: (next: Record<string, PipelineScalar>) => void;
  readonly readonly: boolean;
  readonly action: ReactNode;
  /** The host's own section after the fields (where a workflow runs). */
  readonly extra?: ReactNode;
}): JSX.Element {
  const [moreError, setMoreError] = useState<string | null>(null);
  const moreErrorId = useId();
  // What More inputs edits is decided when Setup opens (or the step is
  // replaced some other way), so a row being edited there stays even once
  // its value is one a field could show.
  const [opened, setOpened] = useState(() => ({
    step,
    edited: actionSetupEditedInputs(spec, inputs),
  }));
  let edited = opened.edited;
  if (!isLatestSetupStep(opened.step, step)) {
    edited = actionSetupEditedInputs(spec, inputs);
    setOpened({ step, edited });
  }
  const held = new Set(
    spec.fields.map((field) => field.key).filter((key) => !edited.has(key)),
  );
  const more = actionSetupMoreInputs(inputs, edited);
  return (
    <ActionSetup
      spec={spec}
      inputs={inputs}
      onInputsChange={onInputsChange}
      readonly={readonly}
      heldInputs={held}
      draftKey={step}
      runsOnClaude={(named): boolean | undefined => {
        const harness = designerAgentHarness(pipeline, named);
        return harness === 'unknown' ? undefined : harness === 'claude';
      }}
      renderModelPicker={({ model, select, defaultLabel, disabled }) => (
        <DesignerModelChoice
          pipeline={pipeline}
          model={model}
          select={select}
          defaultLabel={defaultLabel}
          tooltip="Model the action runs on"
          disabled={disabled}
        />
      )}
      moreInputs={(apply) => (
        <Stack gap="inline">
          <KeyValueEditor
            value={more}
            onChange={(shown) => {
              // A field's input given a value here the field can't show (an
              // expression, a method it doesn't list) is taken over by More
              // inputs: a field sets only what it can show.
              const takenOver = spec.fields
                .filter(
                  (field) =>
                    edited.has(field.key) &&
                    !(field.key in more) &&
                    shown[field.key] !== undefined &&
                    (isWorkflowInputExpression(String(shown[field.key])) ||
                      readActionSetupValue(field, {
                        ...inputs,
                        [field.key]: shown[field.key],
                      }).kind === 'held'),
                )
                .map((field) => field.key);
              const editable = new Set(
                [...edited].filter((key) => !takenOver.includes(key)),
              );
              const next = mergeMoreInputs(inputs, editable, shown);
              // Any other input a field edits is set above, never here.
              if (next === null) {
                setMoreError(
                  'That input is set above. To set it from an expression, enter the expression first.',
                );
                return;
              }
              const refused = apply(next);
              setMoreError(refused);
              if (refused !== null) return;
              // A field's input emptied or removed here is the field's
              // again, so typing into it never hands it back mid-word.
              const regained = spec.fields
                .filter(
                  (field) =>
                    !edited.has(field.key) &&
                    // Only once it's emptied or removed here: typing into
                    // the row keeps it here, whatever it reads as.
                    (next[field.key] === undefined ||
                      String(next[field.key]).trim() === '') &&
                    // A blank that is itself an override stays here.
                    readActionSetupValue(field, next).kind !== 'held',
                )
                .map((field) => field.key);
              if (takenOver.length > 0 || regained.length > 0)
                setOpened((current) => ({
                  ...current,
                  edited: new Set([
                    ...[...current.edited].filter(
                      (key) => !takenOver.includes(key),
                    ),
                    ...regained,
                  ]),
                }));
            }}
            readonly={readonly}
          />
          {moreError !== null ? (
            <FieldError id={moreErrorId}>{moreError}</FieldError>
          ) : null}
        </Stack>
      )}
      moreInputsCount={Object.keys(more).length}
      // Ask for input's rows are checked as the executor checks them.
      confirmInputRows={(fields): boolean =>
        validatePauseInputRequest({ fields }) !== undefined
      }
      extra={extra}
      action={action}
    />
  );
}
