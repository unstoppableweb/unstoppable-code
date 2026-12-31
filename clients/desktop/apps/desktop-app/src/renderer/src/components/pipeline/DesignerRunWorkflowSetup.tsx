import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  Pipeline,
  PipelineLookupRequest,
  PipelineRunTarget,
  PipelineScalar,
  PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { resolvePipelineModelAliasLenient } from '@canopy/pipeline-interop/normalize-pipeline';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import {
  FormField,
  Select,
  Stack,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  RUN_WORKFLOW_SETUP,
  isWorkflowInputExpression,
  type ActionSetupField,
  type ActionSetupOption,
  type ActionSetupSpec,
  type WorkflowInputSpec,
  type WorkflowInputsState,
} from '@canopy/ui-app/workflows';
import {
  childTriggers,
  literalSet,
  lookupOf,
  rememberListedChild,
  parentRunEvents,
  savedWorkflowChoices,
  stepReachingTriggers,
  runWorkflowStepProblems,
  scopesOf,
  type RunWorkflowStepProblems,
} from '@/lib/runWorkflowStepProblems';
import { resolvePipelineTriggerInputs } from '@/lib/pipelineTriggerInputs';
import {
  buildStepTargetFromForm,
  parseStepTargetScope,
  readStepTargetForm,
  TARGET_SCOPE_OPTIONS,
  type StepTargetFormState,
} from '@/lib/pipelineStepTarget';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { DesignerActionSetup } from './DesignerActionSetup';
import {
  runnableWorkflowOptions,
  useReturnCount,
  useRunnableWorkflows,
} from '@/lib/runnableWorkflows';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';

const MAX_LABEL = 200;

const MAX_VALUE_PARTS = 10_000;
const MAX_DEFAULT_TEXT = 200;

function withinSize(value: unknown): boolean {
  const stack: unknown[] = [value];
  let parts = 0;
  for (
    let next = stack.pop();
    next !== undefined || stack.length > 0;
    next = stack.pop()
  ) {
    parts += 1;
    if (parts > MAX_VALUE_PARTS) return false;
    if (typeof next === 'string') {
      parts += Math.floor(next.length / 100);
      continue;
    }
    if (typeof next !== 'object' || next === null) continue;
    for (const child of Array.isArray(next) ? next : Object.values(next))
      stack.push(child);
  }
  return true;
}

function defaultText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string')
    return value.length > MAX_DEFAULT_TEXT
      ? `${value.slice(0, MAX_DEFAULT_TEXT)}…`
      : value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  if (!withinSize(value)) return 'a large value';
  const text = JSON.stringify(value);
  return text.length > MAX_DEFAULT_TEXT
    ? `${text.slice(0, MAX_DEFAULT_TEXT)}…`
    : text;
}

function declaredInputs(
  content: Pipeline,
  parentTriggers: readonly PipelineTriggerType[],
): WorkflowInputsState {
  const resolved = childTriggers(content, parentTriggers).map((trigger) =>
    resolvePipelineTriggerInputs(content, trigger),
  );
  if (resolved.some((entry) => entry.error !== null)) return LOAD_FAILED;
  if (resolved.some((entry) => !withinSize(entry.inputDefs))) return TOO_LARGE;
  const [first] = resolved;
  if (first === undefined) return LOAD_FAILED;
  if (
    resolved.some(
      (entry) => sortedJson(entry.inputDefs) !== sortedJson(first.inputDefs),
    )
  )
    return {
      kind: 'error',
      message:
        'This workflow takes different inputs depending on how this one starts, so they’re written as JSON.',
    };
  const entries: readonly [string, unknown][] = Object.entries(first.inputDefs);
  if (entries.length > MAX_INPUTS) return TOO_LARGE;
  const inputs: WorkflowInputSpec[] = [];
  for (const [name, def] of entries) {
    const input = inputSpecOf(name, def);
    if (input === null) return LOAD_FAILED;
    inputs.push(input);
  }
  return { kind: 'ready', inputs };
}

const TOO_LARGE: WorkflowInputsState = {
  kind: 'error',
  message:
    'This workflow’s inputs are too large to show here, so they’re written as JSON.',
};

const LOAD_FAILED: WorkflowInputsState = {
  kind: 'error',
  message: 'This workflow couldn’t be read, so its inputs are written as JSON.',
};

interface DeclaredWorkflow {
  readonly inputs: WorkflowInputsState;
  readonly scopes: readonly PipelineExecutionScope[] | null;
}

function useDeclaredInputs(
  lookup: PipelineLookupRequest | null,
  chosen: string | null,
  parentTriggers: readonly PipelineTriggerType[],
  returns: number,
): DeclaredWorkflow {
  const key = lookup === null ? null : JSON.stringify(lookup);
  const latest = useRef(lookup);
  latest.current = lookup;
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly content: Pipeline | null;
  } | null>(null);
  useEffect(() => {
    const current = latest.current;
    if (current === null || key === null) return undefined;
    let live = true;
    void window.pipelines
      .get(current)
      .then((result) => {
        if (!live) return;
        setLoaded({
          key,
          content: result.success && result.data ? result.data.content : null,
        });
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (live) setLoaded({ key, content: null });
      });
    return (): void => {
      live = false;
    };
  }, [key, returns]);
  if (chosen === null) return { inputs: { kind: 'none' }, scopes: null };
  if (lookup === null) return { inputs: LOAD_FAILED, scopes: null };
  if (loaded?.key !== key) return { inputs: { kind: 'loading' }, scopes: null };
  return loaded.content === null
    ? { inputs: LOAD_FAILED, scopes: null }
    : {
        inputs: declaredInputs(loaded.content, parentTriggers),
        scopes: scopesOf(loaded.content),
      };
}

const MAX_INPUTS = 200;

const INPUT_TYPES: readonly WorkflowInputSpec['type'][] = [
  'string',
  'number',
  'boolean',
  'choice',
  'json',
];

function bounded(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, MAX_LABEL) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function inputSpecOf(name: string, def: unknown): WorkflowInputSpec | null {
  if (typeof def !== 'object' || def === null || Array.isArray(def))
    return null;
  const rawType: unknown = Reflect.get(def, 'type');
  const type =
    rawType === undefined
      ? 'string'
      : INPUT_TYPES.find((candidate) => candidate === rawType);
  if (type === undefined) return null;
  const rawOptions: unknown = Reflect.get(def, 'options');
  const options =
    Array.isArray(rawOptions) &&
    rawOptions.every((option): option is string => typeof option === 'string')
      ? rawOptions
      : undefined;
  if (type === 'choice' && (options === undefined || options.length === 0))
    return null;
  const fallback: unknown = Reflect.get(def, 'default');
  return {
    ...(name === 'model' && type === 'choice'
      ? { resolveChoice: resolvePipelineModelAliasLenient }
      : {}),
    name,
    type,
    description: bounded(Reflect.get(def, 'description')),
    required: Reflect.get(def, 'required') === true,
    defaultText: defaultText(fallback),
    options,
    min: finiteNumber(Reflect.get(def, 'min')),
    max: finiteNumber(Reflect.get(def, 'max')),
  };
}

function targetShowable(target: PipelineRunTarget | undefined): boolean {
  const raw: unknown = target;
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'object' || raw === null || !withinSize(raw)) return false;
  const scope: unknown = Reflect.get(raw, 'scope');
  if (
    scope !== 'inherit' &&
    scope !== 'global' &&
    scope !== 'directory' &&
    scope !== 'worktree'
  )
    return false;
  if (scope === 'directory') {
    const path: unknown = Reflect.get(raw, 'path');
    if (path !== undefined && typeof path !== 'string') return false;
  }
  if (scope === 'worktree') {
    const worktree: unknown = Reflect.get(raw, 'worktree');
    if (
      typeof Reflect.get(raw, 'workspace_id') !== 'string' ||
      typeof worktree !== 'object' ||
      worktree === null ||
      typeof Reflect.get(worktree, 'id') !== 'string'
    )
      return false;
  }
  return (
    target === undefined ||
    sortedJson(buildStepTargetFromForm(readStepTargetForm(target))) ===
      sortedJson(target)
  );
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner))
      return inner;
    return Object.fromEntries(
      Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

function WhereItRuns({
  target,
  cwd,
  problems,
  onTargetChange,
  readonly,
}: {
  readonly target: PipelineRunTarget | undefined;
  readonly cwd: string;
  readonly problems: RunWorkflowStepProblems;
  readonly onTargetChange: (target: PipelineRunTarget) => void;
  readonly readonly: boolean;
}): JSX.Element {
  if (!targetShowable(target))
    return (
      <FormField label="Where it runs">
        {() => (
          <span
            className="text-xs text-pretty fg-tertiary"
            data-testid="run-workflow-setup-target-held"
          >
            Set in a form Setup can’t show. Edit it in the workflow’s YAML.
          </span>
        )}
      </FormField>
    );
  const form = readStepTargetForm(target);
  const update = (patch: Partial<StepTargetFormState>): void => {
    onTargetChange(buildStepTargetFromForm({ ...form, ...patch }));
  };
  return (
    <Stack gap="section" data-testid="run-workflow-setup-target">
      <FormField
        label="Where it runs"
        description="Inherit runs it where this step runs."
        error={problems.scope ?? undefined}
      >
        {(control) => (
          <Select
            {...control}
            value={form.scope}
            disabled={readonly}
            data-testid="run-workflow-setup-scope"
            options={TARGET_SCOPE_OPTIONS}
            onValueChange={(value): void => {
              const scope = parseStepTargetScope(value);
              if (scope !== undefined && scope !== form.scope)
                update({ scope });
            }}
          />
        )}
      </FormField>
      {form.scope === 'directory' ? (
        <FormField
          label="Path"
          error={problems.cwdAndPath ?? undefined}
          description={
            cwd.trim() !== '' &&
            form.path.trim() !== '' &&
            !(literalSet(cwd) && literalSet(form.path))
              ? 'The step fails if its cwd input and this path both have values when it runs.'
              : undefined
          }
        >
          {(control) => (
            <TextInput
              {...control}
              mono
              value={form.path}
              placeholder="Path for the workflow"
              disabled={readonly}
              data-testid="run-workflow-setup-path"
              onChange={(event): void => update({ path: event.target.value })}
            />
          )}
        </FormField>
      ) : null}
      {form.scope === 'worktree' ? (
        <>
          <FormField label="Project ID">
            {(control) => (
              <TextInput
                {...control}
                mono
                value={form.workspaceId}
                placeholder="workspace_id"
                disabled={readonly}
                onChange={(event): void =>
                  update({ workspaceId: event.target.value })
                }
              />
            )}
          </FormField>
          <FormField label="Worktree ID">
            {(control) => (
              <TextInput
                {...control}
                mono
                value={form.worktreeId}
                placeholder="worktree_id"
                disabled={readonly}
                onChange={(event): void =>
                  update({ worktreeId: event.target.value })
                }
              />
            )}
          </FormField>
        </>
      ) : null}
    </Stack>
  );
}

const RUN_WORKFLOW_BY_REFERENCE =
  'This workflow is set by reference, so its inputs are written as JSON.';

const RUN_WORKFLOW_OWNERS =
  'This window can’t check which workflows this one may run, so the workflow is set by reference and its inputs are written as JSON.';

const RUN_WORKFLOW_PACKAGED =
  'This workflow runs with its installed package, which can name its own workflows. The workflow is set by reference and its inputs are written as JSON.';

export function DesignerRunWorkflowSetup({
  pipeline,
  packaged,
  step,
  inputs,
  target,
  onInputsChange,
  onTargetChange,
  readonly,
  action,
}: {
  readonly pipeline: Pipeline;
  readonly packaged: boolean;
  readonly step: object;
  readonly inputs: Record<string, PipelineScalar>;
  readonly target: PipelineRunTarget | undefined;
  readonly onInputsChange: (next: Record<string, PipelineScalar>) => void;
  readonly onTargetChange: (target: PipelineRunTarget) => void;
  readonly readonly: boolean;
  readonly action: ReactNode;
}): JSX.Element {
  const returns = useReturnCount();
  const {
    pipelines,
    loading,
    disabled: disabledPipelineIds,
  } = useRunnableWorkflows(returns);
  const ownersDecide = useCanopyOrgProjectsEnabled();
  const byReference = packaged
    ? RUN_WORKFLOW_PACKAGED
    : ownersDecide
      ? RUN_WORKFLOW_OWNERS
      : null;
  const runnable = useMemo(
    () =>
      byReference !== null
        ? []
        : savedWorkflowChoices(pipelines, disabledPipelineIds),
    [byReference, pipelines, disabledPipelineIds],
  );
  const workflows: readonly ActionSetupOption[] = useMemo(
    () => runnableWorkflowOptions(runnable),
    [runnable],
  );
  const named = inputs.pipeline === undefined ? '' : String(inputs.pipeline);
  const chosen =
    named.trim() !== '' && !isWorkflowInputExpression(named)
      ? named.trim()
      : null;
  const listed = runnable.find(({ ref }) => ref === chosen)?.info;
  const lookup = listed === undefined ? null : lookupOf(listed);
  const reaching = stepReachingTriggers(pipeline, step);
  const { inputs: declared, scopes: childScopes } = useDeclaredInputs(
    lookup,
    chosen,
    reaching !== null && reaching.length > 0
      ? reaching
      : parentRunEvents(getTriggerTypes(pipeline.on)),
    returns,
  );

  const listedRef = listed === undefined ? null : chosen;
  useEffect(() => {
    rememberListedChild(step, listedRef);
  }, [step, listedRef]);
  const shownDeclared: WorkflowInputsState =
    chosen === null || listed !== undefined
      ? declared
      : loading
        ? { kind: 'loading' }
        : {
            kind: 'error',
            message: byReference ?? RUN_WORKFLOW_BY_REFERENCE,
          };
  const spec: ActionSetupSpec = {
    ...RUN_WORKFLOW_SETUP,
    fields: RUN_WORKFLOW_SETUP.fields.map((field): ActionSetupField =>
      field.kind === 'workflow'
        ? {
            ...field,
            workflows: loading ? 'loading' : workflows,
            ...(byReference !== null
              ? {
                  description: 'Name the workflow to run as Another workflow.',
                }
              : {}),
          }
        : field.kind === 'workflow-inputs'
          ? { ...field, declared: shownDeclared }
          : field,
    ),
  };
  const cwdInput = inputs.cwd;
  return (
    <DesignerActionSetup
      spec={spec}
      pipeline={pipeline}
      step={step}
      inputs={inputs}
      onInputsChange={onInputsChange}
      readonly={readonly}
      extra={
        <WhereItRuns
          target={target}
          cwd={cwdInput === undefined ? '' : String(cwdInput)}
          problems={runWorkflowStepProblems(
            inputs,
            target,
            chosen === null ? null : childScopes,
          )}
          onTargetChange={onTargetChange}
          readonly={readonly}
        />
      }
      action={action}
    />
  );
}
