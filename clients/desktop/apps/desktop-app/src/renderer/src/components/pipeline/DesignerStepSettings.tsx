import { useMemo, type JSX } from 'react';
import { BRAND } from '@canopy/brand/current';
import type { Pipeline, Step } from '@canopy/execution-engine/types/pipeline';
import {
  isSettingsConditionLocked,
  isWorkflowRuleValue,
  readStepCondition,
  readWorkflowCondition,
  writeWorkflowCondition,
  writeWorkflowRule,
  type WorkflowConditionRest,
} from '@canopy/pipeline-interop/workflow-designer-conditions';
import {
  projectWorkflowTrigger,
  runContextRoots,
  toExpressionRoot,
  type WorkflowManualEntry,
} from '@canopy/pipeline-interop/workflow-designer-trigger';
import {
  workflowDesignerRefusalMessage,
  WorkflowStepSettings,
  type WorkflowStepConditionModel,
  type WorkflowStepConditionRest,
} from '@canopy/ui-app/workflows';
import type { UsePipelineEditorReturn } from '../../hooks/usePipelineEditor';
import { JobDetailPanel } from './steps/JobDetailPanel';
import { StepDetailPanel } from './steps/StepDetailPanel';
import type { DesignerEdits } from './useDesignerEdits';

const ROOTS = runContextRoots(BRAND.internalName);
const DEFAULT_ROOT = toExpressionRoot(BRAND.internalName);

function restText(rest: WorkflowConditionRest): string {
  switch (rest.kind) {
    case 'none':
      return '';
    case 'text':
      return rest.text;
    case 'rule':
      return writeWorkflowRule(rest.rule) ?? '';
  }
}

function conditionModel(
  pipeline: Pipeline,
  step: Step,
): {
  readonly model: WorkflowStepConditionModel;
  readonly root: string | undefined;
} {
  const text = readStepCondition(step.if);
  if (isSettingsConditionLocked(step.if, ROOTS))
    return {
      model: {
        entries: null,
        rest: { kind: 'text', text },
        restText: text,
        locked: true,
      },
      root: undefined,
    };
  const view = readWorkflowCondition(text, ROOTS);
  const trigger = projectWorkflowTrigger(pipeline, ROOTS);
  const offered =
    !trigger.fromWorkflow &&
    (trigger.entries.length >= 2 || view.entries !== null);
  if (!offered) {
    const rest: WorkflowStepConditionRest =
      view.entries === null ? view.rest : { kind: 'text', text };
    return {
      model: {
        entries: null,
        rest,
        restText: view.entries === null ? restText(view.rest) : text,
      },
      root: undefined,
    };
  }
  return {
    model: {
      entries: {
        offered: [
          ...trigger.entries,
          ...(view.entries ?? []).filter(
            (entry) => !trigger.entries.includes(entry),
          ),
        ],
        selected: view.entries,
      },
      rest: view.rest,
      restText: restText(view.rest),
    },
    root: view.root,
  };
}

function shownRest(rest: WorkflowStepConditionRest): string {
  return rest.kind === 'text' ? rest.text : restText(rest);
}

function readsBackDifferently(
  pipeline: Pipeline,
  step: Step,
  shown: WorkflowStepConditionModel,
  text: string | undefined,
  next: {
    readonly entries: readonly WorkflowManualEntry[] | null;
    readonly rest: WorkflowStepConditionRest;
  },
): string | null {
  const after: Step = { ...step };
  if (text === undefined) delete after.if;
  else after.if = text;
  const back = conditionModel(pipeline, after).model;
  const selected = back.entries?.selected ?? null;
  const sameEntries =
    !(shown.entries === null && back.entries !== null) &&
    (selected === null
      ? next.entries === null
      : next.entries !== null &&
        selected.length === next.entries.length &&
        selected.every((entry) => next.entries?.includes(entry)));
  if (!sameEntries)
    return workflowDesignerRefusalMessage('condition', {
      kind: 'reads-as-entries',
    });
  if (back.restText !== shownRest(next.rest))
    return workflowDesignerRefusalMessage('condition', {
      kind: 'reads-differently',
    });
  return null;
}

function ruleProblem(rest: WorkflowStepConditionRest): string {
  if (rest.kind !== 'rule')
    return 'This condition can’t be written. Write it as text instead.';
  if (!isWorkflowRuleValue(rest.rule.value))
    return 'Check a value such as inputs.name, steps.<id>.outputs.<name> or needs.<job>.outputs.<name>.';
  if (rest.rule.operator === 'greater-than')
    return 'Enter a number to compare with.';
  return 'This value has both kinds of quote marks, a backslash or a line break. Write the condition as text instead.';
}

export function DesignerStepSettings({
  editor,
  designerEdits,
  jobId,
  stepIndex,
  readonly,
}: {
  readonly editor: UsePipelineEditorReturn;
  readonly designerEdits: DesignerEdits;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly readonly: boolean;
}): JSX.Element | null {
  const pipeline = editor.pipeline;
  const job = pipeline?.jobs[jobId];
  const step = job?.steps[stepIndex];
  const condition = useMemo(
    () => (pipeline && step ? conditionModel(pipeline, step) : null),
    [pipeline, step],
  );
  if (!pipeline || !job || !step || !condition) return null;

  const update = <K extends keyof Step>(
    key: K,
    value: Step[K] | undefined,
  ): void => {
    const next: Step = { ...step };
    if (value === undefined) delete next[key];
    else next[key] = value;
    editor.updateStep(jobId, stepIndex, next);
  };

  return (
    <WorkflowStepSettings
      name={typeof step.name === 'string' ? step.name : ''}
      onNameChange={(value) => update('name', value || undefined)}
      id={step.id ?? ''}
      onIdChange={(value) =>
        designerEdits.renameStep(jobId, stepIndex, value.trim() || undefined)
      }
      condition={condition.model}
      onConditionChange={(next) => {
        const text = writeWorkflowCondition(
          {
            entries: next.entries,
            rest: next.rest,
            ...(condition.root !== undefined ? { root: condition.root } : {}),
          },
          DEFAULT_ROOT,
        );
        if (text === null) return ruleProblem(next.rest);
        return (
          readsBackDifferently(pipeline, step, condition.model, text, next) ??
          designerEdits.setCondition(jobId, stepIndex, text)
        );
      }}
      timeout={
        step.timeout_minutes !== undefined ? String(step.timeout_minutes) : ''
      }
      onTimeoutChange={(value) => {
        if (value === '') {
          update('timeout_minutes', undefined);
          return;
        }
        const minutes = Number(value);
        if (!Number.isNaN(minutes) && minutes >= 0)
          update('timeout_minutes', minutes);
      }}
      continueOnError={step.continue_on_error === true}
      onContinueOnErrorChange={(checked) =>
        update('continue_on_error', checked || undefined)
      }
      job={
        <JobDetailPanel
          key={`${jobId}:${String(editor.historyRevision)}`}
          section="retries"
          framed={false}
          jobId={jobId}
          job={job}
          allJobIds={Object.keys(pipeline.jobs)}
          onChange={editor.updateJob}
          onRenameJob={editor.renameJob}
          onClose={() => undefined}
          readonly={readonly}
        />
      }
      more={
        <StepDetailPanel
          section="more"
          framed={false}
          step={step}
          stepIndex={stepIndex}
          jobId={jobId}
          onChange={(next) => editor.updateStep(jobId, stepIndex, next)}
          onClose={() => undefined}
          readonly={readonly}
        />
      }
      readonly={readonly}
    />
  );
}
