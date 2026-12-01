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
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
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

/** The longest workflow name, input description or choice shown. */
const MAX_LABEL = 200;

/** The most a value's parts are walked before it's called too large. */
const MAX_VALUE_PARTS = 10_000;
/** The longest default shown. */
const MAX_DEFAULT_TEXT = 200;

/**
 * Whether a value read from YAML is small enough to write out: every part
 * is counted each time it's reached, so aliases that share a node (which
 * expand when written) and cycles both stop at the cap.
 */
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
  // A structured default is written out only when it's small; a larger one
  // is named rather than shown.
  if (!withinSize(value)) return 'a large value';
  const text = JSON.stringify(value);
  return text.length > MAX_DEFAULT_TEXT
    ? `${text.slice(0, MAX_DEFAULT_TEXT)}…`
    : text;
}

/**
 * The inputs a child run reads, under the trigger it runs as. When this
 * workflow's triggers would run it under triggers that declare different
 * inputs, which applies isn't known until a run starts: the inputs are
 * written as JSON instead.
 */
function declaredInputs(
  content: Pipeline,
  parentTriggers: readonly PipelineTriggerType[],
): WorkflowInputsState {
  const resolved = childTriggers(content, parentTriggers).map((trigger) =>
    resolvePipelineTriggerInputs(content, trigger),
  );
  if (resolved.some((entry) => entry.error !== null)) return LOAD_FAILED;
  // Compared and shown only when small enough to write out.
  if (resolved.some((entry) => !withinSize(entry.inputDefs))) return TOO_LARGE;
  const [first] = resolved;
  if (first === undefined) return LOAD_FAILED;
  // The executor reads inputs by name, so their order doesn't matter: the
  // first trigger's order is the one shown.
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
  // Read from the child's own file, whatever it holds: anything a field
  // can't show writes the inputs as JSON instead.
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
  /** The scopes its definition declares, once read. */
  readonly scopes: readonly PipelineExecutionScope[] | null;
}

/** The chosen workflow's declared inputs and scopes, read through the host. */

function useDeclaredInputs(
  lookup: PipelineLookupRequest | null,
  chosen: string | null,
  parentTriggers: readonly PipelineTriggerType[],
  returns: number,
): DeclaredWorkflow {
  const key = lookup === null ? null : JSON.stringify(lookup);
  // Read through its key: a new object for the same workflow reads nothing
  // again.
  const latest = useRef(lookup);
  latest.current = lookup;
  // The definition is kept, so a change to this workflow's own triggers
  // reads its inputs again without another read.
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
    // Read again when the window comes back; the last read shows meanwhile.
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

/** The most declared inputs shown as fields. */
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

/**
 * A declared input as a field shows it, or null when it's not one a field
 * can: a type it doesn't know, or a choice without text choices. Anything
 * else of the wrong kind (a description that's a map) is left out.
 */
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
    // The executor reads the `model` input's choice through the pipeline
    // model aliases (`resolvePipelineModelAlias`), so `$cheap` matches the
    // model its options hold.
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

/**
 * Whether a stored `target` is one the fields show and write back as it
 * is. Any other (a field of the wrong kind, or one they don't edit) stays as
 * written.
 */
function targetShowable(target: PipelineRunTarget | undefined): boolean {
  // Read from YAML, whatever it holds: `target: null` inherits, as unset.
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
  // Only a target the fields write back as it is, whatever its key order.
  return (
    target === undefined ||
    sortedJson(buildStepTargetFromForm(readStepTargetForm(target))) ===
      sortedJson(target)
  );
}

/** JSON with each object's keys sorted: the same value whatever the order. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner))
      return inner;
    return Object.fromEntries(
      Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

/**
 * Where the child workflow runs: the step's `target`, as the step panel's
 * Target block edits it.
 */
function WhereItRuns({
  target,
  cwd,
  problems,
  onTargetChange,
  readonly,
}: {
  readonly target: PipelineRunTarget | undefined;
  /** The step's `cwd` input, as stored. */
  readonly cwd: string;
  /** What the executor would refuse in the step as it is. */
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
  // Written as typed: what the step's settings can't do together is shown
  // from the step as it is, and the save refuses it.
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
              ? 'The run refuses this step if its cwd input and this path both fill in.'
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

/**
 * Setup for Run another workflow in the desktop Designer (CAN-7836 phase
 * 05b): the shared form with this computer's workflows to choose from, the
 * chosen one's declared inputs, and where it runs (the step's `target`).
 */
const RUN_WORKFLOW_BY_REFERENCE =
  'This workflow is set by reference, so its inputs are written as JSON.';

const RUN_WORKFLOW_OWNERS =
  'Which workflows this one may run depends on who owns each, which this window can’t check, so a workflow is set by reference and its inputs written as JSON.';

const RUN_WORKFLOW_PACKAGED =
  'This workflow runs with its installed package, which can name its own workflows, so a workflow is set by reference and its inputs written as JSON.';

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
  /**
   * The workflow runs with an installed package: the child resolver reads a
   * reference as one of the package's own workflows first
   * (`resolveUncheckedChildPipeline`'s `packageOverlay` branch, before any
   * saved or bundled ID), which this window can't see.
   */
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
  // Which workflows this one may run depends on who owns each, once
  // workflows have owners (the org-projects flag the host's
  // `pipelineResourceContextEnabled` reads): the child resolver then admits
  // a child only by `validateDependencyGraph` (execution-engine's
  // resource-context-policy.ts), and owners aren't in this window's list.
  const ownersDecide = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key),
  );
  // Why no listed workflow is sure to run as shown, if none is.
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
  // Read as the child resolver reads it (`pipelineRef?.trim()` in
  // `resolveUncheckedChildPipeline`): spaces around it are kept as typed,
  // but name the same workflow.
  // Any value is read as its text (`resolveActionInputs`), so `pipeline:
  // 42` names the workflow `42`.
  const named = inputs.pipeline === undefined ? '' : String(inputs.pipeline);
  const chosen =
    named.trim() !== '' && !isWorkflowInputExpression(named)
      ? named.trim()
      : null;
  const listed = runnable.find(({ ref }) => ref === chosen)?.info;
  const lookup = listed === undefined ? null : lookupOf(listed);
  // The child's inputs under the triggers that can reach this step, as the
  // save checks them (`stepReachingTriggers`); all the workflow's when that
  // can't be told, or when none reaches it.
  const reaching = stepReachingTriggers(pipeline, step);
  const { inputs: declared, scopes: childScopes } = useDeclaredInputs(
    lookup,
    chosen,
    reaching !== null && reaching.length > 0
      ? reaching
      : parentRunEvents(getTriggerTypes(pipeline.on)),
    returns,
  );

  // The Designer save checks a step against the child scopes read here;
  // while they load, or can't be read, the executor checks them at run
  // time.
  const listedRef = listed === undefined ? null : chosen;
  useEffect(() => {
    rememberListedChild(step, listedRef);
  }, [step, listedRef]);
  // Only a listed workflow's inputs are known: any other reference may run
  // a file this window can't see, so its inputs are written as JSON.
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
    fields: RUN_WORKFLOW_SETUP.fields.map(
      (field): ActionSetupField =>
        field.kind === 'workflow'
          ? {
              ...field,
              workflows: loading ? 'loading' : workflows,
              ...(byReference !== null
                ? {
                    description:
                      'Name the workflow to run as Another workflow.',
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
