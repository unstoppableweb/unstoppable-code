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

/** The bundled action a step's committed Uses names, or null. */
function committedAction(step: Step | undefined): string | null {
  return step?.uses === undefined ? null : builtinActionId(step.uses);
}

/** The inputs the workflow's triggers declare, each run's inputs. */
function triggerInputNames(pipeline: Pick<Pipeline, 'on'>): string[] {
  const on = pipeline.on;
  if (on === undefined || on === null || typeof on === 'string') return [];
  return [on.dispatch, on.plan_ready, on.task_ready, on.workflow].flatMap(
    (trigger) => Object.keys(trigger?.inputs ?? {}),
  );
}

/** The workflow's own model alias ids. */
function pipelineModelAliasIds(
  pipeline: Pick<Pipeline, 'model_aliases'> | null | undefined,
): readonly string[] {
  if (!pipeline) return [];
  return (designerAgentAliases(pipeline).model_aliases ?? []).map((alias) =>
    alias.id.trim(),
  );
}

/**
 * A step's Setup tab in the Designer (CAN-7836 phase 03): the shared layout
 * for its action when there is one, applying each field to the step's
 * inputs as the step panel always has, and `fallback`, today's key/value
 * editor, for every other action.
 */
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
  /** Today's Setup fields, for an action with no layout. */
  readonly fallback: ReactNode;
  /** The step's action and other step fields, under the layout. */
  readonly action: ReactNode;
  /** The workflow runs with an installed package's overlay. */
  readonly packaged?: boolean;
}): JSX.Element | null {
  const pipeline = editor.pipeline;
  const step = pipeline?.jobs[jobId]?.steps[stepIndex];
  const inputs = useMemo(() => step?.with ?? {}, [step]);
  // The layout, and the inputs More inputs owns, are the ones the step had
  // when the panel opened or focus last left its action fields: typing in
  // Uses, or in More inputs, never swaps the editor under the field being
  // typed in. A new selection, undo or applied edit mounts it again.
  const [opened, setOpened] = useState(() => ({
    layout: step === undefined ? null : workflowSetupLayout(step.uses),
    action: committedAction(step),
    edited: askAnAgentEditedInputs(step?.with ?? {}),
  }));
  const { layout, action: committed, edited } = opened;
  // A step switched to Script forgets its layout: back to Action it takes
  // the one its `uses` names then, or the fallback editor for none.
  if (step?.run !== undefined && layout !== null)
    setOpened({
      layout: null,
      action: null,
      edited: askAnAgentEditedInputs(step.with ?? {}),
    });
  const latest = useRef(step);
  latest.current = step;
  // Once Uses is committed (focus leaves it), the layout follows it.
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

  // A preset typed in More inputs is written whole: until it is one the
  // action takes (or one refused), it waits here, and a save waits for it.
  // Both are kept for the step across a card switch, like Setup's drafts.
  const [moreError, setMoreError] = useSetupDraft(step, 'moreError');
  const moreErrorId = useId();
  const [presetDraft, setPresetDraft] = useSetupDraft(step, 'presetDraft');
  // Setup's drafts are its own: once its layout is gone (another action, or
  // Script), nothing shows them, so they don't hold a save. This runs after
  // Setup has closed.
  // A script step always has its layout (Run script).
  const showsLayout =
    step?.run !== undefined || (layout !== null && step !== undefined);
  // The preset draft is Ask an agent's More inputs: another layout (Start
  // chat) never shows it, so it doesn't hold a save there.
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
  // A script step (or one just switched to Script) shows Run script.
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
  // The action Uses names once it's committed: typing in Uses never swaps
  // the form under it.
  const actionSpec =
    layout === 'action-form' && committed !== null
      ? actionSetupSpec(committed)
      : null;
  if (layout === 'action-form' && actionSpec === null)
    return <div onBlur={recheck}>{fallback}</div>;
  // Run another workflow also edits where it runs: the step's `target`.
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
        // A new action's form starts fresh.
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
          // A chat being checked, or a place waiting for its task, stays
          // with the step through Setup's own edits.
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
    // The step's Setup drafts go with it now, not once Setup next renders:
    // Escape can close Setup in the same keystroke.
    moveSetupDrafts(step, updated);
    editor.updateStep(jobId, stepIndex, updated);
  };
  // A control above that wrote a value it can't show hands that input to
  // More inputs at once; edits in More inputs keep ownership as it was.
  const onLayoutInputsChange = (next: Record<string, PipelineScalar>): void => {
    onInputsChange(next);
    const narrowed = narrowEditedInputs(edited, next);
    if (narrowed !== edited)
      setOpened({ layout, action: committed, edited: narrowed });
  };
  const more = moreInputsOf(inputs, edited);
  // What the step's runner gets besides its own inputs: the workflow's,
  // job's and step's env, and each trigger input as an INPUT_ variable.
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
      // Only catalog models open in the picker: another ID (OpenCode,
      // Cursor, Ollama) stays in the model ID box, which replay masks.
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
              // Any value counts, whatever its type: a preset switched to a
              // number or a switch is checked as the text the runner reads.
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
              // Another input edited while a preset is typed keeps the
              // stored preset; the typed one stays here.
              const candidate = { ...shown };
              if (presetDraft !== null && !presetEdited) {
                if (more.permission_preset === undefined)
                  delete candidate.permission_preset;
                else candidate.permission_preset = more.permission_preset;
              }
              const next = mergeMoreInputs(inputs, edited, candidate);
              // A key the layout edits is set above, never here: renaming
              // onto it would drop one of the two values. Coupled inputs
              // changed here pass the same checks as the controls above.
              const problem =
                next === null
                  ? 'That input is set above. Use another name.'
                  : (askAnAgentInputsProblem(inputs, next, (model) =>
                      designerAgentHarness(pipeline, model),
                    ) ??
                    // Removing an input here can expose one the step
                    // inherits under that name.
                    (askAnAgentExposesInherited(
                      inputs,
                      next,
                      inherited,
                      (model) => designerAgentHarness(pipeline, model),
                    )
                      ? ASK_AN_AGENT_REFUSALS.inheritedInput
                      : null));
              // A refused edit leaves the preset being typed as it was: one
              // that renamed or removed the row never happened.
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
      // Drafts are kept for this step object; any edit replaces it.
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
