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
  readonly step: object;
  readonly inputs: Record<string, PipelineScalar>;
  readonly onInputsChange: (next: Record<string, PipelineScalar>) => void;
  readonly readonly: boolean;
  readonly action: ReactNode;
  readonly extra?: ReactNode;
}): JSX.Element {
  const [moreError, setMoreError] = useState<string | null>(null);
  const moreErrorId = useId();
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
              if (next === null) {
                setMoreError(
                  'That input is set above. To set it from an expression, enter the expression first.',
                );
                return;
              }
              const refused = apply(next);
              setMoreError(refused);
              if (refused !== null) return;
              const regained = spec.fields
                .filter(
                  (field) =>
                    !edited.has(field.key) &&
                    (next[field.key] === undefined ||
                      String(next[field.key]).trim() === '') &&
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
      confirmInputRows={(fields): boolean =>
        validatePauseInputRequest({ fields }) !== undefined
      }
      extra={extra}
      action={action}
    />
  );
}
