import * as path from 'node:path';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { isPipelineHostActionId } from '@canopy/execution-engine/pipelines/host-actions';
import { resolveActionRuntime } from './action-resolver';
import type { ResolvedActionRuntime } from './action-resolver';
import {
  getNormalizedTriggerInputDefs,
  resolvePipelineInputs,
} from './executor/execution-context';
import { matrixModelAxisOf } from '@canopy/pipeline-interop/cloud-preflight';
import { MAX_NESTED_STEP_DEPTH } from './executor/nesting-limit';
import {
  assignStepIds,
  normalizePipeline,
} from './executor/normalize-pipeline';
import { resolvePipelineModelAliasLenient } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import type { ExecutionRuntime } from './executor/types';
import { filterPipelinePackageOverlayForStep } from './package-runtime';
import {
  getExecutionHarnessForModel,
  getModelSource,
} from '@canopy/execution-engine/model-catalog';
import { isNativeOnlyHarness } from '@canopy/execution-engine/model-harnesses';
import type { ModelHarness } from '@canopy/execution-engine/types/model-harnesses';
import type {
  ActionDefinition,
  Pipeline,
  PipelinePackageBinding,
  PipelinePackageCapabilityOverlay,
  PipelineScalar,
  ShellType,
  Step,
} from '@canopy/execution-engine/types/pipeline';

export const DAEMON_PIPELINE_REFUSAL_REASONS = [
  'model_step',
  'host_step',
  'child_pipeline',
  'tsx_runtime',
  'dynamic_action',
  'unresolved_action',
  'too_deep',
  'unknown_runtime',
  'model_provider',
  'model_action',
  'dynamic_model',
  'model_alias',
  'plugin_collections',
  'host_paths',
  'host_inputs',
] as const;
export type DaemonPipelineRefusalReason =
  (typeof DAEMON_PIPELINE_REFUSAL_REASONS)[number];

export const DAEMON_MODEL_BUILTIN_ACTIONS: ReadonlySet<string> = new Set([
  'agent-loop',
  'agent-prompt',
  'agent-resume',
  'condenser',
  'git-commit-push',
  'github-create-pr',
  'parallel-agents',
  'plan-with-review',
  'quality-gate',
  'router',
]);

export type DaemonModelHarness = 'claude' | 'codex';

export const DAEMON_PORTABLE_MODEL_ACTIONS: ReadonlyMap<
  string,
  readonly DaemonModelHarness[]
> = new Map([
  ['agent-prompt', ['claude', 'codex']],
  ['agent-resume', ['claude', 'codex']],
  ['agent-loop', ['claude']],
  ['plan-with-review', ['claude']],
  ['quality-gate', ['claude']],
  ['router', ['claude']],
  ['condenser', ['claude']],
  ['parallel-agents', ['claude']],
]);

export const DAEMON_OWNER_HOOK_MODEL_ACTIONS: ReadonlyMap<
  string,
  readonly DaemonModelHarness[]
> = new Map([['git-commit-push', ['claude']]]);

const DAEMON_OWNER_HOOK_PORTABLE_MODEL_ACTIONS: ReadonlyMap<
  string,
  readonly DaemonModelHarness[]
> = new Map([
  ...DAEMON_PORTABLE_MODEL_ACTIONS,
  ...DAEMON_OWNER_HOOK_MODEL_ACTIONS,
]);

export const DAEMON_BROKERED_REPOSITORY_MODEL_ACTIONS: ReadonlyMap<
  string,
  readonly DaemonModelHarness[]
> = new Map([
  ['git-commit-push', ['claude']],
  ['github-create-pr', ['claude']],
]);

const DAEMON_BROKERED_PORTABLE_MODEL_ACTIONS: ReadonlyMap<
  string,
  readonly DaemonModelHarness[]
> = new Map([
  ...DAEMON_PORTABLE_MODEL_ACTIONS,
  ...DAEMON_BROKERED_REPOSITORY_MODEL_ACTIONS,
]);

export const DAEMON_ACTION_MODEL_INPUTS: ReadonlyMap<
  string,
  {
    readonly input: string;
    readonly preferenceEnvSuffix: string;
    readonly runnerDefault: string;
  }
> = new Map([
  [
    'git-commit-push',
    {
      input: 'commit_model',
      preferenceEnvSuffix: 'PREF_COMMIT_GENERATION_MODEL',
      runnerDefault: 'haiku',
    },
  ],
  [
    'github-create-pr',
    {
      input: 'pr_model',
      preferenceEnvSuffix: 'PREF_PR_GENERATION_MODEL',
      runnerDefault: 'sonnet',
    },
  ],
]);

export const DAEMON_OLLAMA_MODEL_ACTIONS: ReadonlySet<string> = new Set([
  'agent-prompt',
  'agent-resume',
]);

export const DAEMON_ALIAS_MODEL_ACTIONS: ReadonlySet<string> = new Set([
  'agent-prompt',
  'agent-resume',
]);

export type DaemonClassifiedPipeline = Pick<
  Pipeline,
  'jobs' | 'defaults' | 'model_aliases' | 'plugin_collections'
>;

export interface DaemonModelAliasResolution {
  readonly base: string;
  readonly plugins: boolean;
  readonly codexPlugins?: boolean;
}

export interface DaemonPipelineClassifierOptions {
  readonly modelSteps?: 'refuse' | 'claude_codex';
  readonly pastModelSteps?: 'stop' | 'check';
  readonly hostSteps?: 'refuse' | 'owner';
  readonly commitHooks?: 'refuse' | 'owner';
  readonly repositoryActions?: 'refuse' | 'brokered';
  readonly compositeModels?: 'refuse' | 'resolve';
  readonly hostAttachments?: 'refuse' | 'copy';
  readonly sendInputs?: 'refuse' | 'owner';
  readonly childPipelines?: 'refuse' | 'host';
  readonly delegatedChildren?: 'refuse' | 'owner';
  readonly childTargets?: 'refuse' | 'checked';
  readonly expressionModels?: 'refuse' | 'owner';
  readonly matrixModels?: 'refuse' | 'owner';
  readonly codexPlugins?: 'refuse' | 'owner';
  readonly runtimeModels?: 'refuse' | 'owner';
  readonly modelProviders?: 'refuse' | 'owner';
  readonly modelTurns?: 'refuse' | 'owner';
}

export type DaemonSendInput = 'paths' | 'model' | 'plugins' | 'unknown_action';

export type DaemonPipelineClassification =
  | {
      readonly eligible: true;
      readonly modelSteps: number;
      readonly modelHarnesses: readonly DaemonModelHarness[];
      readonly hostSteps?: number;
      readonly childPipelines?: number;
      readonly sendInputs?: readonly DaemonSendInput[];
      readonly browserActions?: true;
      readonly runtimeModels?: number;
    }
  | {
      readonly eligible: false;
      readonly reason: DaemonPipelineRefusalReason;
      readonly jobId: string;
      readonly stepIndex: number;
      readonly uses?: string;
    };

export interface DaemonPipelineModelSelection {
  readonly harness: DaemonModelHarness;
  readonly model: string | null;
  readonly aliasId?: string;
  readonly action: string;
  readonly step: Step;
}

export interface DaemonDeferredStep {
  readonly reason: DaemonPipelineRefusalReason;
  readonly unchecked: boolean;
}

export interface DaemonPipelineAppTurn {
  readonly jobId: string;
  readonly stepIndex: number;
  readonly stepId: string;
  readonly action: string;
  readonly model: string;
  readonly aliasId?: string;
}

export type DaemonPipelineAppTurnSelection = DaemonPipelineAppTurn &
  Pick<DaemonPipelineModelSelection, 'step'> & {
    readonly bringsPlugins: boolean;
  };

export interface DaemonPipelineClassifierContext {
  readonly onAppTurn?: (turn: DaemonPipelineAppTurnSelection) => void;
  readonly turnStep?: Pick<
    DaemonPipelineAppTurn,
    'jobId' | 'stepIndex' | 'stepId'
  >;
  readonly onStepDeferred?: (deferred: DaemonDeferredStep) => void;
  readonly onChildPipeline?: () => void;
  readonly onModelSelection?: (selection: DaemonPipelineModelSelection) => void;
  readonly onMessageModel?: () => void;
  readonly onRuntimeModel?: (action: string) => void;
  readonly onMessageFiles?: () => void;
  readonly onNodeRuntimeRequired?: () => void;
  readonly runtime: Pick<
    ExecutionRuntime,
    | 'bundledActionsDir'
    | 'getProjectActionsDir'
    | 'getProjectActionsDirCandidates'
    | 'tsxCli'
  >;
  readonly repoPath?: string;
  readonly modelAliases?: Readonly<Record<string, DaemonModelAliasResolution>>;
  readonly pluginCollections?: ReadonlySet<string>;
  readonly codexPluginCollections?: ReadonlySet<string>;
  readonly codexPluginAdmission?: (
    collectionId: string | undefined,
    aliasId: string | undefined,
  ) => boolean;
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly packageOverlay?: PipelinePackageCapabilityOverlay;
  readonly packageBindings?: readonly PipelinePackageBinding[];
}

const INPUT_MODEL_EXPRESSION =
  /^\$\{\{\s*inputs\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}$/;

type StepInputs =
  | { readonly kind: 'run' }
  | {
      readonly kind: 'composite';
      readonly values: Readonly<Record<string, string | null>>;
      readonly matrixInputs: ReadonlySet<string>;
    }
  | { readonly kind: 'unknown' };

const RUN_INPUTS: StepInputs = { kind: 'run' };
const UNKNOWN_INPUTS: StepInputs = { kind: 'unknown' };

function namesMatrixAxis(value: string, inputs: StepInputs): boolean {
  if (matrixModelAxisOf(value) !== null) return true;
  const name = INPUT_MODEL_EXPRESSION.exec(value.trim())?.[1];
  return (
    inputs.kind === 'composite' &&
    name !== undefined &&
    inputs.matrixInputs.has(name)
  );
}

function inputValue(
  name: string,
  inputs: StepInputs,
  context: DaemonPipelineClassifierContext,
): string | null {
  switch (inputs.kind) {
    case 'run': {
      const value = context.inputs?.[name];
      return typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
        ? String(value)
        : null;
    }
    case 'composite':
      return Object.prototype.hasOwnProperty.call(inputs.values, name)
        ? (inputs.values[name] ?? null)
        : '';
    default:
      return null;
  }
}

function staticWithValue(
  value: PipelineScalar,
  inputs: StepInputs,
  context: DaemonPipelineClassifierContext,
): string | null {
  if (typeof value !== 'string') return String(value);
  if (!value.includes('${{')) return value;
  const name = INPUT_MODEL_EXPRESSION.exec(value.trim())?.[1];
  return name === undefined ? null : inputValue(name, inputs, context);
}

function normalizedWith(step: Step): Step['with'] {
  const model = step.with?.model;
  return typeof model === 'string'
    ? { ...step.with, model: resolvePipelineModelAliasLenient(model) }
    : step.with;
}

function compositeInputs(
  step: Step,
  definition: ActionDefinition,
  inputs: StepInputs,
  context: DaemonPipelineClassifierContext,
): StepInputs {
  const provided = normalizedWith(step) ?? {};
  const values: Record<string, string | null> = {};
  const matrixInputs = new Set(
    Object.entries(provided).flatMap(([name, value]) =>
      typeof value === 'string' && matrixModelAxisOf(value) !== null
        ? [name]
        : [],
    ),
  );
  for (const [name, input] of Object.entries(definition.inputs ?? {})) {
    const given = provided[name];
    if (given !== undefined && given !== null)
      values[name] = staticWithValue(given, inputs, context);
    else if (input.default !== undefined) values[name] = String(input.default);
  }
  for (const [name, value] of Object.entries(provided))
    if (!Object.prototype.hasOwnProperty.call(values, name))
      values[name] = staticWithValue(value, inputs, context);
  return { kind: 'composite', values, matrixInputs };
}

export function resolveDaemonPipelineInputs(
  pipeline: Pipeline,
  inputs: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  try {
    return resolvePipelineInputs(
      getNormalizedTriggerInputDefs(normalizePipeline(pipeline), 'dispatch'),
      inputs === undefined ? undefined : { ...inputs },
    );
  } catch {
    return undefined;
  }
}

const BUILTIN_ACTION_PREFIX = 'builtin/';

function tsxRuntime(
  context: DaemonPipelineClassifierContext,
): DaemonPipelineRefusalReason | null {
  context.onNodeRuntimeRequired?.();
  return context.runtime.tsxCli ? null : 'tsx_runtime';
}

interface HostStepTally {
  readonly admit: boolean;
  readonly copyAttachments: boolean;
  readonly sendInputs: Set<DaemonSendInput> | null;
  readonly unresolvedCollections: boolean;
  count: number;
  browserActions: boolean;
  readonly admitChildren: boolean;
  readonly delegateChildren: boolean;
  readonly checkChildTargets: boolean;
  children: number;
}

function classifyChildPipelineStep(
  step: Step,
  context: DaemonPipelineClassifierContext,
  hosts: HostStepTally,
): DaemonPipelineRefusalReason | null {
  context.onChildPipeline?.();
  if (!hosts.admitChildren) return 'child_pipeline';
  const { target } = step;
  if (
    target !== undefined &&
    target.scope !== 'inherit' &&
    !hosts.checkChildTargets
  ) {
    const delegated = target.scope === 'worktree' || target.scope === 'global';
    if (!hosts.delegateChildren || !delegated) return 'child_pipeline';
  }
  hosts.children += 1;
  return null;
}

const SEND_HOST_PATH_INPUTS = [
  'attachments',
  'attachment_paths',
  'attachment_prompt_contexts',
  'file_references',
] as const;

const SEND_FILE_INPUTS = [...SEND_HOST_PATH_INPUTS, 'text_file'] as const;

const SEND_APP_RESOLVED_INPUTS = ['model', 'plugin_collection_id'] as const;

function resolveOrNull(
  uses: string,
  context: DaemonPipelineClassifierContext,
): ResolvedActionRuntime | null {
  try {
    return resolveActionRuntime(
      uses,
      context.runtime,
      context.repoPath,
      context.packageOverlay,
    );
  } catch {
    return null;
  }
}

function deferAction(
  uses: string,
  context: DaemonPipelineClassifierContext,
): DaemonPipelineRefusalReason | null {
  const reason = uses.includes('${{') ? 'dynamic_action' : 'unresolved_action';
  if (!context.onStepDeferred) return reason;
  context.onStepDeferred({ reason, unchecked: uses.startsWith('project/') });
  return null;
}

function classifyHostStep(
  step: Step,
  uses: string,
  resolved: ResolvedActionRuntime,
  context: DaemonPipelineClassifierContext,
  hosts: HostStepTally,
): DaemonPipelineRefusalReason | null {
  if (!hosts.admit) return 'host_step';
  const name = builtinActionName(uses, resolved, context);
  const used = hosts.sendInputs;
  if (name === null) return 'host_step';
  if (!isPipelineHostActionId(name)) {
    if (used === null) return 'host_step';
    used.add('unknown_action').add('model');
    context.onMessageModel?.();
  }
  if (
    name === 'send-agent-message' &&
    SEND_FILE_INPUTS.some((input) => step.with?.[input] !== undefined)
  )
    context.onMessageFiles?.();
  if (
    name === 'send-agent-message' &&
    SEND_HOST_PATH_INPUTS.some(
      (input) =>
        step.with?.[input] !== undefined &&
        !(input === 'attachments' && hosts.copyAttachments),
    )
  ) {
    if (used === null) return 'host_paths';
    used.add('paths');
  }
  if (
    name === 'send-agent-message' &&
    SEND_APP_RESOLVED_INPUTS.some((input) => step.with?.[input] !== undefined)
  ) {
    if (used === null) return 'host_inputs';
    if (step.with?.model !== undefined) {
      used.add('model');
      context.onMessageModel?.();
    }
    if (step.with?.plugin_collection_id !== undefined) {
      if (hosts.unresolvedCollections) return 'host_inputs';
      used.add('plugins');
    }
  }
  hosts.count += 1;
  hosts.browserActions ||= name === 'browser-actions';
  return null;
}

function builtinActionName(
  uses: string,
  resolved: ResolvedActionRuntime,
  context: DaemonPipelineClassifierContext,
): string | null {
  if (!uses.startsWith(BUILTIN_ACTION_PREFIX)) return null;
  return path.relative(
    path.resolve(context.runtime.bundledActionsDir),
    resolved.actionDir,
  );
}

function classifyStep(
  step: Step,
  context: DaemonPipelineClassifierContext,
  depth: number,
  inheritedShell: ShellType | undefined,
  hosts: HostStepTally,
  checkPastModels: boolean,
  known?: ResolvedActionRuntime,
): DaemonPipelineRefusalReason | null {
  const hint: unknown = step.log_format_hint;
  const agentHint = typeof hint === 'string' && hint.trim() === 'agent';
  if (agentHint && !checkPastModels) return 'model_step';
  if (
    checkPastModels &&
    (Number(Boolean(step.run)) + Number(Boolean(step.uses)) !== 1 ||
      (hint !== undefined && (!agentHint || step.run)))
  )
    return 'unknown_runtime';
  const shell = step.shell ?? inheritedShell;
  const uses = step.uses;
  if (uses === undefined) {
    if (
      checkPastModels &&
      shell !== undefined &&
      !Object.prototype.hasOwnProperty.call(EXECUTOR_SHELLS, shell)
    )
      return 'unknown_runtime';
    if (shell === 'node') context.onNodeRuntimeRequired?.();
    const runtime = shell === 'tsx' ? tsxRuntime(context) : null;
    return runtime ?? (agentHint ? 'model_step' : null);
  }
  const resolved =
    known ?? (uses.includes('${{') ? null : resolveOrNull(uses, context));
  if (!resolved) return deferAction(uses, context);
  const definition = resolved.definition;
  const builtin = builtinActionName(uses, resolved, context);
  if (
    agentHint ||
    definition.log_format_hint === 'agent' ||
    (builtin !== null &&
      DAEMON_MODEL_BUILTIN_ACTIONS.has(builtin.toLowerCase()))
  ) {
    return checkPastModels
      ? checkedModelStepAction(
          step,
          uses,
          resolved,
          context,
          depth,
          shell,
          hosts,
        )
      : 'model_step';
  }
  switch (definition.runs.using) {
    case 'host':
      return classifyHostStep(step, uses, resolved, context, hosts);
    case 'pipeline':
      return classifyChildPipelineStep(step, context, hosts);
    case 'tsx':
      return tsxRuntime(context);
    case 'node':
      context.onNodeRuntimeRequired?.();
      return null;
    case 'python':
      return null;
    case 'composite':
      return classifySteps(
        definition.runs.steps,
        context,
        depth + 1,
        shell,
        hosts,
        checkPastModels,
      );
    default:
      return 'unknown_runtime';
  }
}

const EXECUTOR_SHELLS: Readonly<Record<ShellType, true>> = {
  bash: true,
  sh: true,
  pwsh: true,
  powershell: true,
  cmd: true,
  python: true,
  node: true,
  tsx: true,
};

function checkedModelStepAction(
  step: Step,
  uses: string,
  resolved: ResolvedActionRuntime,
  context: DaemonPipelineClassifierContext,
  depth: number,
  shell: ShellType | undefined,
  hosts: HostStepTally,
): DaemonPipelineRefusalReason {
  const definition = resolved.definition;
  switch (definition.runs.using) {
    case 'composite':
      return (
        classifySteps(
          definition.runs.steps,
          context,
          depth + 1,
          shell,
          hosts,
          true,
        ) ?? 'model_step'
      );
    case 'tsx':
      return tsxRuntime(context) ?? 'model_step';
    case 'node':
      context.onNodeRuntimeRequired?.();
      return 'model_step';
    case 'python':
      return 'model_step';
    case 'host':
      return (
        classifyHostStep(step, uses, resolved, context, hosts) ?? 'model_step'
      );
    case 'pipeline':
      return classifyChildPipelineStep(step, context, hosts) ?? 'model_step';
    default:
      return 'unknown_runtime';
  }
}

function tooDeep(steps: readonly Step[], depth: number): boolean {
  return depth >= MAX_NESTED_STEP_DEPTH && steps.length > 0;
}

function classifySteps(
  steps: readonly Step[],
  context: DaemonPipelineClassifierContext,
  depth: number,
  inheritedShell: ShellType | undefined,
  hosts: HostStepTally,
  checkPastModels: boolean,
): DaemonPipelineRefusalReason | null {
  if (tooDeep(steps, depth)) return 'too_deep';
  let modelStep = false;
  let refusal: DaemonPipelineRefusalReason | undefined;
  for (const step of steps) {
    const reason = classifyStep(
      step,
      context,
      depth,
      inheritedShell,
      hosts,
      checkPastModels,
    );
    if (!checkPastModels) {
      if (reason) return reason;
    } else if (reason === 'child_pipeline') return reason;
    else if (reason === 'model_step') modelStep = true;
    else if (reason) refusal ??= reason;
  }
  return refusal ?? (modelStep ? 'model_step' : null);
}

interface ModelStepTally {
  count: number;
  readonly harnesses: Set<DaemonModelHarness>;
  readonly actions: ReadonlyMap<string, readonly DaemonModelHarness[]>;
  readonly compositeModels: boolean;
  readonly expressionModels: boolean;
  readonly matrixModels: boolean;
  readonly ownerPlugins: boolean;
  readonly runtimeModels: boolean;
  unresolved: number;
  readonly ownerProviders: boolean;
  readonly ownerTurns: boolean;
}

function stepModelValue(
  step: Step,
  definition: ActionDefinition,
  name: string,
  env: Readonly<Record<string, string>> | undefined,
): string {
  const spec = DAEMON_ACTION_MODEL_INPUTS.get(name);
  if (spec) {
    const raw = step.with?.[spec.input];
    if (raw !== undefined) return String(raw).trim() || spec.runnerDefault;
    return (
      getBrandEnv(env ?? {}, spec.preferenceEnvSuffix)?.trim() ||
      spec.runnerDefault
    );
  }
  const value = normalizedWith(step)?.model;
  if (value !== undefined) return String(value);
  const fallback = definition.inputs?.model?.default;
  return typeof fallback === 'string' ? fallback : '';
}

function admittedModelHarness(
  name: string,
  model: string,
  actions: ReadonlyMap<string, readonly DaemonModelHarness[]>,
  ownerProviders = false,
  ownerTurns = false,
): ModelHarness | undefined {
  if (ownerProviders) {
    const harness = getExecutionHarnessForModel(model) ?? 'claude';
    return harness === 'claude' ||
      harness === 'codex' ||
      (ownerTurns && isNativeOnlyHarness(harness))
      ? harness
      : undefined;
  }
  if (
    getModelSource(model) === 'ollama' &&
    !DAEMON_OLLAMA_MODEL_ACTIONS.has(name)
  )
    return undefined;
  const resolved = getExecutionHarnessForModel(model);
  return actions.get(name)?.find((candidate) => candidate === resolved);
}

function usesBuiltinAction(step: Step, name: string): boolean {
  return step.uses?.toLowerCase() === BUILTIN_ACTION_PREFIX + name;
}

export function hasDaemonPullRequestSteps(
  pipeline: DaemonClassifiedPipeline,
): boolean {
  return Object.values(pipeline.jobs).some((job) =>
    job.steps.some((step) => usesBuiltinAction(step, 'github-create-pr')),
  );
}

export function hasDaemonPublishReviewSteps(
  pipeline: DaemonClassifiedPipeline,
): boolean {
  return Object.values(pipeline.jobs).some((job) =>
    job.steps.some((step) => usesBuiltinAction(step, 'github-publish-review')),
  );
}

export function admitsRuntimeCommitPreference(
  env: Readonly<Record<string, string>>,
  modelProviders: boolean,
): boolean {
  return [...DAEMON_ACTION_MODEL_INPUTS].every(
    ([name, spec]) =>
      admittedModelHarness(
        name,
        getBrandEnv(env, spec.preferenceEnvSuffix)?.trim() ||
          spec.runnerDefault,
        DAEMON_BROKERED_REPOSITORY_MODEL_ACTIONS,
        modelProviders,
      ) !== undefined,
  );
}

export function admitsDaemonCommitPreference(
  pipeline: DaemonClassifiedPipeline,
  env: Readonly<Record<string, string>>,
  {
    runtimeModels = false,
    modelProviders = false,
    appTurns = [],
  }: {
    runtimeModels?: boolean;
    modelProviders?: boolean;
    appTurns?: readonly DaemonPipelineAppTurn[];
  } = {},
): boolean {
  if (runtimeModels && !admitsRuntimeCommitPreference(env, modelProviders))
    return false;
  return [...DAEMON_ACTION_MODEL_INPUTS].every(([name, spec]) => {
    const model =
      getBrandEnv(env, spec.preferenceEnvSuffix)?.trim() || spec.runnerDefault;
    const admitted = admittedModelHarness(
      name,
      model,
      DAEMON_BROKERED_REPOSITORY_MODEL_ACTIONS,
      modelProviders,
    );
    return !Object.entries(pipeline.jobs).some(([jobId, job]) =>
      job.steps.some(
        (step, stepIndex) =>
          usesBuiltinAction(step, name) &&
          step.with?.[spec.input] === undefined &&
          !appTurns.some(
            (turn) =>
              turn.jobId === jobId &&
              turn.stepIndex === stepIndex &&
              turn.model === model,
          ) &&
          (pipeline.model_aliases?.some((alias) => alias.id === model) ||
            !admitted),
      ),
    );
  });
}

function authoredModel(step: Step, name: string): PipelineScalar | undefined {
  const spec = DAEMON_ACTION_MODEL_INPUTS.get(name);
  return spec ? step.with?.[spec.input] : step.with?.model;
}

const APP_TURN_MAX_DEPTH = 1;

function classifyRuntimeModel(
  pipeline: DaemonClassifiedPipeline,
  step: Step,
  name: string,
  context: DaemonPipelineClassifierContext,
  tally: ModelStepTally,
): DaemonPipelineRefusalReason | null {
  if (DAEMON_ALIAS_MODEL_ACTIONS.has(name)) {
    const collectionId = step.with?.plugin_collection_id;
    if (context.packageOverlay !== undefined) return 'plugin_collections';
    if (typeof collectionId === 'string') {
      const id = collectionId.trim();
      if (
        context.codexPluginCollections?.has(id) !== true ||
        context.codexPluginAdmission?.(id, undefined) === false
      )
        return 'plugin_collections';
    }
    const probe: ModelStepTally = {
      ...tally,
      harnesses: new Set(),
    };
    const { onModelSelection: _selection, ...silent } = context;
    void _selection;
    for (const { id } of pipeline.model_aliases ?? []) {
      if (context.modelAliases?.[id] === undefined) continue;
      const reason = classifyModelValue(
        pipeline,
        step,
        name,
        id,
        silent,
        probe,
        false,
      );
      if (reason) return reason;
    }
  }
  tally.count += 1;
  tally.unresolved += 1;
  context.onRuntimeModel?.(name);
  return null;
}

function classifyUnappliedAlias(
  step: Step,
  name: string,
  aliasId: string,
  context: DaemonPipelineClassifierContext,
  tally: ModelStepTally,
): DaemonPipelineRefusalReason | null {
  const base = DAEMON_ACTION_MODEL_INPUTS.has(name)
    ? context.modelAliases?.[aliasId]?.base.trim()
    : undefined;
  const model = base || aliasId;
  const harness =
    getExecutionHarnessForModel(model) === undefined
      ? 'claude'
      : admittedModelHarness(name, model, tally.actions, tally.ownerProviders);
  if (harness !== 'claude' && harness !== 'codex') return 'model_provider';
  tally.count += 1;
  tally.harnesses.add(harness);
  context.onModelSelection?.({ harness, model, aliasId, action: name, step });
  return null;
}

function classifyModelStep(
  pipeline: DaemonClassifiedPipeline,
  step: Step,
  definition: ActionDefinition,
  name: string,
  context: DaemonPipelineClassifierContext,
  inputs: StepInputs,
  tally: ModelStepTally,
  depth: number,
): DaemonPipelineRefusalReason | null {
  if (
    pipeline.plugin_collections?.some(
      (collection) => !context.pluginCollections?.has(collection.id.trim()),
    )
  )
    return 'plugin_collections';
  const collectionId = step.with?.plugin_collection_id;
  if (
    collectionId !== undefined &&
    !tally.ownerPlugins &&
    (!DAEMON_ALIAS_MODEL_ACTIONS.has(name) ||
      typeof collectionId !== 'string' ||
      !context.pluginCollections?.has(collectionId.trim()))
  )
    return 'plugin_collections';
  let value = stepModelValue(step, definition, name, context.env);
  if (value.includes('${{')) {
    const authored = tally.runtimeModels
      ? authoredModel(step, name)
      : step.with?.model;
    const resolved =
      authored === undefined ? null : staticWithValue(value, inputs, context);
    if (resolved === null) {
      if (tally.runtimeModels)
        return classifyRuntimeModel(pipeline, step, name, context, tally);
      if (
        !tally.expressionModels &&
        !(tally.matrixModels && namesMatrixAxis(value, inputs))
      )
        return 'dynamic_model';
      tally.count += 1;
      return null;
    }
    value =
      resolved.trim() ||
      (DAEMON_ACTION_MODEL_INPUTS.get(name)?.runnerDefault ?? '');
  }
  return classifyModelValue(
    pipeline,
    step,
    name,
    value,
    context,
    tally,
    depth <= APP_TURN_MAX_DEPTH,
  );
}

function classifyModelValue(
  pipeline: DaemonClassifiedPipeline,
  step: Step,
  name: string,
  value: string,
  context: DaemonPipelineClassifierContext,
  tally: ModelStepTally,
  mayRunInApp: boolean,
): DaemonPipelineRefusalReason | null {
  const collectionId = step.with?.plugin_collection_id;
  let addsPlugins = collectionId !== undefined;
  let model = value.trim();
  let codexServable =
    collectionId === undefined ||
    (typeof collectionId === 'string' &&
      context.codexPluginCollections?.has(collectionId.trim()) === true);
  let aliasId: string | undefined;
  if (pipeline.model_aliases?.some((alias) => alias.id === model)) {
    aliasId = model;
    const target = DAEMON_ALIAS_MODEL_ACTIONS.has(name)
      ? context.modelAliases?.[model]
      : undefined;
    if (target === undefined) {
      if (!tally.runtimeModels) return 'model_alias';
      return DAEMON_ALIAS_MODEL_ACTIONS.has(name)
        ? classifyRuntimeModel(pipeline, step, name, context, tally)
        : classifyUnappliedAlias(step, name, model, context, tally);
    }
    addsPlugins ||= target.plugins;
    if (target.plugins && target.codexPlugins !== true) codexServable = false;
    model = target.base.trim();
  }
  let harness: DaemonModelHarness;
  if (model.length === 0) {
    harness = 'claude';
  } else {
    const admitted = admittedModelHarness(
      name,
      model,
      tally.actions,
      tally.ownerProviders,
      tally.ownerTurns && mayRunInApp,
    );
    if (isNativeOnlyHarness(admitted)) {
      const bringsPlugins = addsPlugins || context.packageOverlay !== undefined;
      if (context.onAppTurn) {
        if (!context.turnStep) return 'model_provider';
        context.onAppTurn({
          ...context.turnStep,
          action: name,
          model,
          ...(aliasId !== undefined && { aliasId }),
          step,
          bringsPlugins,
        });
      }
      if (bringsPlugins) return 'plugin_collections';
      tally.count += 1;
      return null;
    }
    if (admitted !== 'claude' && admitted !== 'codex') return 'model_provider';
    harness = admitted;
  }
  if (
    addsPlugins &&
    harness === 'codex' &&
    codexServable &&
    context.codexPluginAdmission !== undefined &&
    !context.codexPluginAdmission(
      typeof collectionId === 'string' ? collectionId.trim() : undefined,
      aliasId,
    )
  )
    codexServable = false;
  if (
    addsPlugins &&
    !tally.ownerPlugins &&
    harness !== 'claude' &&
    !(harness === 'codex' && codexServable)
  )
    return 'plugin_collections';
  if (
    harness === 'codex' &&
    !tally.ownerPlugins &&
    context.packageOverlay !== undefined
  )
    return 'plugin_collections';
  tally.count += 1;
  tally.harnesses.add(harness);
  context.onModelSelection?.({
    harness,
    model: model || null,
    ...(aliasId !== undefined && { aliasId }),
    action: name,
    step,
  });
  return null;
}

function classifyStepAdmittingModels(
  pipeline: DaemonClassifiedPipeline,
  step: Step,
  context: DaemonPipelineClassifierContext,
  depth: number,
  inheritedShell: ShellType | undefined,
  tally: ModelStepTally,
  hosts: HostStepTally,
  inputs: StepInputs,
  known?: ResolvedActionRuntime,
): DaemonPipelineRefusalReason | null {
  const shell = step.shell ?? inheritedShell;
  const uses = step.uses;
  if (uses === undefined) {
    if (step.log_format_hint === 'agent') {
      if (!tally.runtimeModels) return 'model_action';
      tally.count += 1;
    }
    if (shell === 'node') context.onNodeRuntimeRequired?.();
    return shell === 'tsx' ? tsxRuntime(context) : null;
  }
  const resolved =
    known ?? (uses.includes('${{') ? null : resolveOrNull(uses, context));
  if (!resolved) return deferAction(uses, context);
  const definition = resolved.definition;
  switch (definition.runs.using) {
    case 'composite':
      return classifyStepsAdmittingModels(
        pipeline,
        definition.runs.steps,
        context,
        depth + 1,
        shell,
        tally,
        hosts,
        tally.compositeModels
          ? compositeInputs(step, definition, inputs, context)
          : UNKNOWN_INPUTS,
      );
    case 'host':
      return classifyHostStep(step, uses, resolved, context, hosts);
    case 'pipeline':
      return classifyChildPipelineStep(step, context, hosts);
    case 'tsx':
      return tsxRuntime(context);
    case 'node':
    case 'python': {
      if (definition.runs.using === 'node') context.onNodeRuntimeRequired?.();
      const name = builtinActionName(uses, resolved, context)?.toLowerCase();
      if (
        name !== undefined &&
        depth > 0 &&
        !tally.runtimeModels &&
        DAEMON_OWNER_HOOK_MODEL_ACTIONS.has(name)
      )
        return 'model_action';
      if (name !== undefined && tally.actions.has(name)) {
        return classifyModelStep(
          pipeline,
          step,
          definition,
          name,
          context,
          inputs,
          tally,
          depth,
        );
      }
      if (
        step.log_format_hint === 'agent' ||
        definition.log_format_hint === 'agent' ||
        (name !== undefined && DAEMON_MODEL_BUILTIN_ACTIONS.has(name))
      ) {
        if (!tally.runtimeModels) return 'model_action';
        tally.count += 1;
      }
      return null;
    }
    default:
      return 'unknown_runtime';
  }
}

function classifyStepsAdmittingModels(
  pipeline: DaemonClassifiedPipeline,
  steps: readonly Step[],
  context: DaemonPipelineClassifierContext,
  depth: number,
  inheritedShell: ShellType | undefined,
  tally: ModelStepTally,
  hosts: HostStepTally,
  inputs: StepInputs,
): DaemonPipelineRefusalReason | null {
  if (tooDeep(steps, depth)) return 'too_deep';
  for (const step of steps) {
    const reason = classifyStepAdmittingModels(
      pipeline,
      step,
      context,
      depth,
      inheritedShell,
      tally,
      hosts,
      inputs,
    );
    if (reason) return reason;
  }
  return null;
}

function stepContexts(
  pipeline: Pipeline | DaemonClassifiedPipeline,
  context: DaemonPipelineClassifierContext,
): (jobId: string, stepIndex: number) => DaemonPipelineClassifierContext {
  const { packageOverlay, packageBindings, ...rest } = context;
  if (packageOverlay === undefined || packageBindings === undefined)
    return () => context;
  const bindings = [...packageBindings];
  const ids = new Map<string, readonly string[]>();
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    try {
      ids.set(
        jobId,
        assignStepIds(job.steps, jobId).map((step) => step.id),
      );
    } catch {}
  }
  return (jobId, stepIndex) => {
    const stepId = ids.get(jobId)?.[stepIndex];
    const overlay =
      stepId === undefined
        ? undefined
        : filterPipelinePackageOverlayForStep(
            packageOverlay,
            bindings,
            jobId,
            stepId,
          );
    return overlay === undefined ? rest : { ...rest, packageOverlay: overlay };
  };
}

function turnStepId(
  job: DaemonClassifiedPipeline['jobs'][string],
  jobId: string,
  stepIndex: number,
): string | undefined {
  try {
    return assignStepIds(job.steps, jobId)[stepIndex]?.id;
  } catch {
    return undefined;
  }
}

function modelTallyOf(
  options: DaemonPipelineClassifierOptions | undefined,
): ModelStepTally {
  return {
    count: 0,
    harnesses: new Set(),
    actions:
      options?.repositoryActions === 'brokered' ||
      options?.runtimeModels === 'owner'
        ? DAEMON_BROKERED_PORTABLE_MODEL_ACTIONS
        : options?.commitHooks === 'owner'
          ? DAEMON_OWNER_HOOK_PORTABLE_MODEL_ACTIONS
          : DAEMON_PORTABLE_MODEL_ACTIONS,
    compositeModels: options?.compositeModels === 'resolve',
    expressionModels: options?.expressionModels === 'owner',
    matrixModels: options?.matrixModels === 'owner',
    ownerPlugins: options?.codexPlugins === 'owner',
    runtimeModels: options?.runtimeModels === 'owner',
    unresolved: 0,
    ownerProviders: options?.modelProviders === 'owner',
    ownerTurns: options?.modelTurns === 'owner',
  };
}

function hostTallyOf(
  pipeline: DaemonClassifiedPipeline,
  context: DaemonPipelineClassifierContext,
  options: DaemonPipelineClassifierOptions | undefined,
): HostStepTally {
  return {
    admit: options?.hostSteps === 'owner',
    copyAttachments: options?.hostAttachments === 'copy',
    sendInputs:
      options?.sendInputs === 'owner' ? new Set<DaemonSendInput>() : null,
    unresolvedCollections:
      pipeline.plugin_collections?.some(
        (collection) => !context.pluginCollections?.has(collection.id.trim()),
      ) === true,
    count: 0,
    browserActions: false,
    admitChildren: options?.childPipelines === 'host',
    delegateChildren:
      options?.childPipelines === 'host' &&
      options.delegatedChildren === 'owner',
    checkChildTargets: options?.childTargets === 'checked',
    children: 0,
  };
}

export interface DaemonReachedStep {
  readonly step: Step;
  readonly action: ResolvedActionRuntime | null;
  readonly nested: boolean;
}

export function classifyDaemonReachedStep(
  pipeline: DaemonClassifiedPipeline,
  { step, action, nested }: DaemonReachedStep,
  context: DaemonPipelineClassifierContext,
  options: DaemonPipelineClassifierOptions,
): DaemonPipelineRefusalReason | null {
  const using = action?.definition.runs.using;
  if (using === 'composite') return null;
  if (
    using === 'pipeline' &&
    (nested || !usesBuiltinAction(step, 'run-pipeline'))
  )
    return 'child_pipeline';
  if (
    nested &&
    options.runtimeModels !== 'owner' &&
    usesBuiltinAction(step, 'github-create-pr')
  )
    return 'model_action';
  const depth = nested ? 1 : 0;
  const hosts = hostTallyOf(pipeline, context, options);
  const known = action ?? undefined;
  return options.modelSteps === 'claude_codex'
    ? classifyStepAdmittingModels(
        pipeline,
        step,
        context,
        depth,
        undefined,
        modelTallyOf(options),
        hosts,
        RUN_INPUTS,
        known,
      )
    : classifyStep(step, context, depth, undefined, hosts, false, known);
}

export function classifyDaemonPipeline(
  pipeline: Pipeline | DaemonClassifiedPipeline,
  context: DaemonPipelineClassifierContext,
  options?: DaemonPipelineClassifierOptions,
): DaemonPipelineClassification {
  const admitModels = options?.modelSteps === 'claude_codex';
  const tally = modelTallyOf(options);
  const hosts = hostTallyOf(pipeline, context, options);
  const checkPastModels = !admitModels && options?.pastModelSteps === 'check';
  let firstModelStep: DaemonPipelineClassification | undefined;
  let firstRefusal: DaemonPipelineClassification | undefined;
  const contextOf = stepContexts(pipeline, context);
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const jobShell = job.defaults?.run?.shell ?? pipeline.defaults?.run?.shell;
    for (const [stepIndex, step] of job.steps.entries()) {
      const stepId = context.onAppTurn && turnStepId(job, jobId, stepIndex);
      const stepContext = {
        ...contextOf(jobId, stepIndex),
        ...(stepId !== undefined && {
          turnStep: { jobId, stepIndex, stepId },
        }),
      };
      const reason = admitModels
        ? classifyStepAdmittingModels(
            pipeline,
            step,
            stepContext,
            0,
            jobShell,
            tally,
            hosts,
            RUN_INPUTS,
          )
        : classifyStep(step, stepContext, 0, jobShell, hosts, checkPastModels);
      if (reason === 'too_deep' && context.onStepDeferred) {
        context.onStepDeferred({ reason, unchecked: true });
        continue;
      }
      if (reason) {
        const refusal: DaemonPipelineClassification = {
          eligible: false,
          reason,
          jobId,
          stepIndex,
          ...(step.uses !== undefined ? { uses: step.uses } : {}),
        };
        if (!checkPastModels || reason === 'child_pipeline') return refusal;
        if (reason === 'model_step') firstModelStep ??= refusal;
        else firstRefusal ??= refusal;
      }
    }
  }
  if (firstRefusal) return firstRefusal;
  if (firstModelStep) return firstModelStep;
  return {
    eligible: true,
    modelSteps: tally.count,
    modelHarnesses: [...tally.harnesses].sort(),
    ...(hosts.admit && { hostSteps: hosts.count }),
    ...(hosts.admitChildren && { childPipelines: hosts.children }),
    ...(hosts.sendInputs !== null &&
      hosts.sendInputs.size > 0 && {
        sendInputs: [...hosts.sendInputs].sort(),
      }),
    ...(hosts.browserActions && { browserActions: true }),
    ...(tally.runtimeModels && { runtimeModels: tally.unresolved }),
  };
}
