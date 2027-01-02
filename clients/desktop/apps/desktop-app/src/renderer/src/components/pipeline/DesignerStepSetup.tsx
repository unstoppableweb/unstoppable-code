import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  Pipeline,
  PipelineScalar,
  Step,
} from '@canopy/execution-engine/types/pipeline';
import { getSupportedThinkingLevelsForModel } from '@canopy/desktop-shared/types';
import { Button, FieldError, Stack } from '@canopy/ui-shared/components';
import {
  ASK_AN_AGENT_INPUTS,
  ASK_AN_AGENT_REFUSALS,
  AskAnAgentSetup,
  askAnAgentExposesInherited,
  askAnAgentRunnerVariable,
  askAnAgentEditedInputs,
  askAnAgentInputsProblem,
  discardSetupDrafts,
  isAskAnAgentPresetValue,
  moveSetupDrafts,
  usePendingWorkflowField,
  useSetupDraft,
  mergeMoreInputs,
  narrowEditedInputs,
  moreInputsOf,
  ScriptSetup,
  actionSetupSpec,
  builtinActionId,
  setScriptSetupField,
  workflowSetupLayout,
} from '@canopy/ui-app/workflows';
import { ModelPicker } from '@/components/chat/ModelPicker';
import {
  designerAgentAliases,
  designerAgentHarness,
  designerAgentModelId,
  designerAgentModelListed,
} from '@/lib/designerAgentHarness';
import type { UsePipelineEditorReturn } from '../../hooks/usePipelineEditor';
import { KeyValueEditor } from './shared/KeyValueEditor';
import { DesignerStartChatSetup } from './DesignerStartChatSetup';
import { DesignerActionSetup } from './DesignerActionSetup';
import { DesignerRunWorkflowSetup } from './DesignerRunWorkflowSetup';
import { withStepTarget } from '@/lib/pipelineStepTarget';
import { PIPELINE_SHELL_OPTIONS } from './pipeline-shell-options';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';

function committedAction(step: Step | undefined): string | null {
  return step?.uses === undefined ? null : builtinActionId(step.uses);
}

function triggerInputNames(pipeline: Pick<Pipeline, 'on'>): string[] {
  const on = pipeline.on;
  if (on === undefined || on === null || typeof on === 'string') return [];
  return [on.dispatch, on.plan_ready, on.task_ready, on.workflow].flatMap(
    (trigger) => Object.keys(trigger?.inputs ?? {}),
  );
}

function pipelineModelAliasIds(
  pipeline: Pick<Pipeline, 'model_aliases'> | null | undefined,
): readonly string[] {
  if (!pipeline) return [];
  return (designerAgentAliases(pipeline).model_aliases ?? []).map((alias) =>
    alias.id.trim(),
  );
}

export function DesignerStepSetup({
  editor,
  jobId,
  stepIndex,
  readonly,
  fallback,
  action,
  packaged = false,
}: {
  readonly editor: UsePipelineEditorReturn;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly readonly: boolean;
  readonly fallback: ReactNode;
  readonly action: ReactNode;
  readonly packaged?: boolean;
}): JSX.Element | null {
  const pipeline = editor.pipeline;
  const step = pipeline?.jobs[jobId]?.steps[stepIndex];
  const inputs = useMemo(() => step?.with ?? {}, [step]);
  const [opened, setOpened] = useState(() => ({
    layout: step === undefined ? null : workflowSetupLayout(step.uses),
    action: committedAction(step),
    edited: askAnAgentEditedInputs(step?.with ?? {}),
  }));
  const { layout, action: committed, edited } = opened;
  if (step?.run !== undefined && layout !== null)
    setOpened({
      layout: null,
      action: null,
      edited: askAnAgentEditedInputs(step.with ?? {}),
    });
  const latest = useRef(step);
  latest.current = step;
  const recheck = (): void => {
    const current = latest.current;
    const next =
      current === undefined ? null : workflowSetupLayout(current.uses);
    const nextAction = committedAction(current);
    if (next !== layout || nextAction !== committed)
      setOpened({
        layout: next,
        action: nextAction,
        edited: askAnAgentEditedInputs(current?.with ?? {}),
      });
  };

  const [moreError, setMoreError] = useSetupDraft(step, 'moreError');
  const moreErrorId = useId();
  const [presetDraft, setPresetDraft] = useSetupDraft(step, 'presetDraft');
  const showsLayout =
    step?.run !== undefined || (layout !== null && step !== undefined);
  const showsAskAnAgent = layout === 'ask-an-agent' && step?.run === undefined;
  usePendingWorkflowField(showsAskAnAgent && presetDraft !== null);
  useEffect(() => {
    if (step === undefined) return;
    if (!showsLayout) discardSetupDrafts(step);
    if (showsAskAnAgent) return;
    setPresetDraft(null);
    setMoreError(null);
  }, [showsLayout, showsAskAnAgent, step, setPresetDraft, setMoreError]);
  if (!pipeline || !step) return null;
  if (step.run !== undefined)
    return (
      <ScriptSetup
        fields={step}
        onFieldChange={(key, value): void => {
          const updated = setScriptSetupField(step, key, value);
          moveSetupDrafts(step, updated);
          editor.updateStep(jobId, stepIndex, updated);
        }}
        shells={PIPELINE_SHELL_OPTIONS}
        defaultShellLabel={pt(uiText.pipelineShell.unsetDefault)}
        draftKey={step}
        readonly={readonly}
        action={<div onBlur={recheck}>{action}</div>}
      />
    );
  if (layout === null) return <div onBlur={recheck}>{fallback}</div>;
  const actionSpec =
    layout === 'action-form' && committed !== null
      ? actionSetupSpec(committed)
      : null;
  if (layout === 'action-form' && actionSpec === null)
    return <div onBlur={recheck}>{fallback}</div>;
  if (actionSpec !== null && actionSpec.action === 'run-pipeline')
    return (
      <DesignerRunWorkflowSetup
        key={actionSpec.action}
        pipeline={pipeline}
        packaged={packaged}
        step={step}
        inputs={inputs}
        target={step.target}
        onInputsChange={(next): void => {
          const updated: Step = { ...step };
          if (Object.keys(next).length > 0) updated.with = next;
          else delete updated.with;
          moveSetupDrafts(step, updated);
          editor.updateStep(jobId, stepIndex, updated);
        }}
        onTargetChange={(target): void => {
          const updated: Step = withStepTarget(step, target);
          moveSetupDrafts(step, updated);
          editor.updateStep(jobId, stepIndex, updated);
        }}
        readonly={readonly}
        action={<div onBlur={recheck}>{action}</div>}
      />
    );
  if (actionSpec !== null)
    return (
      <DesignerActionSetup
        key={actionSpec.action}
        spec={actionSpec}
        pipeline={pipeline}
        step={step}
        inputs={inputs}
        onInputsChange={(next): void => {
          const updated: Step = { ...step };
          if (Object.keys(next).length > 0) updated.with = next;
          else delete updated.with;
          moveSetupDrafts(step, updated);
          editor.updateStep(jobId, stepIndex, updated);
        }}
        readonly={readonly}
        action={<div onBlur={recheck}>{action}</div>}
      />
    );
  if (layout === 'start-chat')
    return (
      <DesignerStartChatSetup
        pipeline={pipeline}
        step={step}
        literalApplies={step.uses === 'builtin/send-agent-message'}
        inputs={inputs}
        onInputsChange={(next): void => {
          const updated: Step = { ...step };
          if (Object.keys(next).length > 0) updated.with = next;
          else delete updated.with;
          moveSetupDrafts(step, updated);
          editor.updateStep(jobId, stepIndex, updated);
        }}
        readonly={readonly}
        action={<div onBlur={recheck}>{action}</div>}
      />
    );

  const onInputsChange = (next: Record<string, PipelineScalar>): void => {
    const updated: Step = { ...step };
    if (Object.keys(next).length > 0) updated.with = next;
    else delete updated.with;
    moveSetupDrafts(step, updated);
    editor.updateStep(jobId, stepIndex, updated);
  };
  const onLayoutInputsChange = (next: Record<string, PipelineScalar>): void => {
    onInputsChange(next);
    const narrowed = narrowEditedInputs(edited, next);
    if (narrowed !== edited)
      setOpened({ layout, action: committed, edited: narrowed });
  };
  const more = moreInputsOf(inputs, edited);
  const inherited = [
    ...Object.keys(pipeline.env ?? {}),
    ...Object.keys(pipeline.jobs[jobId]?.env ?? {}),
    ...Object.keys(step.env ?? {}),
    ...triggerInputNames(pipeline).map(askAnAgentRunnerVariable),
  ];
  const shownMore =
    presetDraft === null ? more : { ...more, permission_preset: presetDraft };
  const modelValue = inputs.model;
  const modelId =
    typeof modelValue === 'string' && modelValue.trim() !== ''
      ? designerAgentModelId(pipeline, modelValue)
      : null;
  const harness = designerAgentHarness(pipeline, modelValue);

  return (
    <AskAnAgentSetup
      inputs={inputs}
      onInputsChange={onLayoutInputsChange}
      harnessOf={(model) => designerAgentHarness(pipeline, model)}
      renderModelPicker={({ model, select, disabled }) => (
        <ModelPicker
          capsule
          currentModel={model}
          onModelChange={(next) => select(next)}
          allowWorkspaceDefault
          workspaceDefaultLabel="Default model"
          placeholderLabel="Default model"
          hideAgents
          disabled={disabled}
          triggerTooltip="Model this step runs on"
        />
      )}
      modelAliases={pipelineModelAliasIds(pipeline)}
      isKnownModel={(model) => designerAgentModelListed(pipeline, model)}
      thinkingLevels={getSupportedThinkingLevelsForModel(
        modelId ?? undefined,
        harness === 'codex' ? 'codex' : undefined,
      )}
      moreInputs={
        <Stack
          gap="inline"
          {...(presetDraft !== null
            ? { 'data-workflow-field-unsaved': '' }
            : {})}
        >
          <KeyValueEditor
            value={shownMore}
            onChange={(shown) => {
              const typedValue = shown.permission_preset;
              const typed =
                typedValue === undefined ? undefined : String(typedValue);
              const presetEdited = typedValue !== shownMore.permission_preset;
              if (
                presetEdited &&
                typed !== undefined &&
                !isAskAnAgentPresetValue(typed)
              ) {
                setPresetDraft(typed);
                setMoreError(ASK_AN_AGENT_REFUSALS.presetIncomplete);
                return;
              }
              const candidate = { ...shown };
              if (presetDraft !== null && !presetEdited) {
                if (more.permission_preset === undefined)
                  delete candidate.permission_preset;
                else candidate.permission_preset = more.permission_preset;
              }
              const next = mergeMoreInputs(inputs, edited, candidate);
              const problem =
                next === null
                  ? 'That input is set above. Use another name.'
                  : (askAnAgentInputsProblem(inputs, next, (model) =>
                      designerAgentHarness(pipeline, model),
                    ) ??
                    (askAnAgentExposesInherited(
                      inputs,
                      next,
                      inherited,
                      (model) => designerAgentHarness(pipeline, model),
                    )
                      ? ASK_AN_AGENT_REFUSALS.inheritedInput
                      : null));
              const draftAfter = presetEdited
                ? problem !== null
                  ? (typed ?? presetDraft)
                  : null
                : presetDraft;
              setPresetDraft(draftAfter);
              setMoreError(
                problem ??
                  (draftAfter !== null
                    ? (moreError ?? ASK_AN_AGENT_REFUSALS.presetIncomplete)
                    : null),
              );
              if (next !== null && problem === null) onInputsChange(next);
            }}
            readonly={readonly}
          />
          {moreError !== null ? (
            <FieldError
              id={moreErrorId}
              data-testid="ask-an-agent-setup-more-error"
            >
              {moreError}
            </FieldError>
          ) : null}
          {presetDraft !== null ? (
            <div>
              <Button
                variant="ghost"
                size="compact"
                data-testid="ask-an-agent-setup-more-discard"
                onClick={(): void => {
                  setPresetDraft(null);
                  setMoreError(null);
                }}
              >
                Discard this edit
              </Button>
            </div>
          ) : null}
        </Stack>
      }
      moreInputsCount={Object.keys(more).length}
      draftKey={step}
      inheritedInputs={inherited}
      moreInputsPending={presetDraft !== null}
      keptInMoreInputs={
        new Set(ASK_AN_AGENT_INPUTS.filter((key) => !edited.has(key)))
      }
      action={<div onBlur={recheck}>{action}</div>}
      readonly={readonly}
    />
  );
}
