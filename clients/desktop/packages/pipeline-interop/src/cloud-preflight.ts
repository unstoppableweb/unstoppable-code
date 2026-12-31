import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
import type { Job, Pipeline, ShellType, Step } from './document';
import { expandStaticMatrix, normalizeMatrixStrategy } from './matrix';
import { STATIC_MODEL_REFERENCE_ALIASES } from './static-model-reference-aliases';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import { executionContextSatisfies, normalizePipelineScopes } from './scope';

export const CLOUD_RUN_REFUSAL_REASONS = [
  'child_pipeline',
  'model_action',
  'dynamic_action',
  'dynamic_model',
  'model_alias',
  'plugin_collections',
  'host_paths',
  'host_inputs',
  'unresolved_action',
  'action_scope',
  'orchestrator',
  'desktop_path',
  'windows_shell',
  'local_state',
  'local_runtime',
  'run_scope',
  'desktop_browser',
] as const;

export type CloudRunRefusalReason = (typeof CLOUD_RUN_REFUSAL_REASONS)[number];

export interface CloudRunRefusal {
  readonly reason: CloudRunRefusalReason;
  readonly parityId: string;
  readonly message: string;
  readonly jobId?: string;
  readonly stepIndex?: number;
  readonly uses?: string;
}

export const CLOUD_RUN_BUNDLED_ACTIONS: Readonly<
  Record<string, 'portable' | CloudRunRefusalReason>
> = {
  'agent-loop': 'portable',
  'agent-prompt': 'portable',
  'agent-resume': 'portable',
  'browser-actions': 'desktop_browser',
  coder: 'portable',
  'comms-setup': 'portable',
  'complexity-assessor': 'portable',
  condenser: 'portable',
  'context-discovery': 'portable',
  'create-bot-entry': 'portable',
  'create-project-entry': 'portable',
  'create-worktree': 'portable',
  'discover-review-tracks': 'portable',
  discovery: 'portable',
  'find-tickets': 'portable',
  'gather-linear-context': 'portable',
  'git-commit-push': 'portable',
  'git-workspace-details': 'portable',
  'github-create-pr': 'portable',
  'github-fetch-branch-pr': 'portable',
  'github-post-review-comment': 'portable',
  'github-publish-review': 'portable',
  'greenfield-detection': 'portable',
  'hello-world-js': 'portable',
  'hello-world-py': 'portable',
  'hello-world-ts': 'portable',
  'historical-context': 'portable',
  'http-request': 'portable',
  memory: 'portable',
  'memory-read': 'portable',
  'memory-write': 'portable',
  'move-to-group': 'portable',
  notify: 'portable',
  'parallel-agents': 'portable',
  'phase-compaction': 'portable',
  'pipeline-report': 'portable',
  'plan-path-validation': 'portable',
  'plan-validation': 'portable',
  'plan-with-review': 'portable',
  planner: 'portable',
  'qa-fixer': 'portable',
  'qa-reviewer': 'portable',
  'quality-gate': 'portable',
  'read-linear-ticket': 'portable',
  'read-ticket': 'portable',
  'request-input': 'portable',
  'requirements-from-task': 'portable',
  'requirements-interactive': 'portable',
  router: 'portable',
  'run-pipeline': 'portable',
  'send-agent-message': 'portable',
  'spec-critic': 'portable',
  'spec-gatherer': 'portable',
  'spec-quick': 'portable',
  'spec-researcher': 'portable',
  'spec-validation': 'portable',
  'spec-writer': 'portable',
  'wait-for-agent-reply': 'portable',
};

export const CLOUD_RUN_PORTABLE_MODEL_ACTIONS: ReadonlySet<string> = new Set([
  'agent-prompt',
  'agent-resume',
  'agent-loop',
  'plan-with-review',
  'quality-gate',
  'router',
  'condenser',
  'parallel-agents',
]);

export const CLOUD_RUN_COMPOSITE_MODEL_ACTIONS: Readonly<
  Record<
    string,
    { readonly action: string; readonly forwardsPermissionPreset: boolean }
  >
> = {
  coder: { action: 'agent-prompt', forwardsPermissionPreset: true },
  'complexity-assessor': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'context-discovery': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  discovery: { action: 'agent-prompt', forwardsPermissionPreset: true },
  'greenfield-detection': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'historical-context': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'phase-compaction': { action: 'condenser', forwardsPermissionPreset: false },
  planner: { action: 'agent-prompt', forwardsPermissionPreset: false },
  'plan-validation': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'qa-fixer': { action: 'agent-prompt', forwardsPermissionPreset: true },
  'qa-reviewer': { action: 'agent-prompt', forwardsPermissionPreset: false },
  'requirements-from-task': {
    action: 'agent-prompt',
    forwardsPermissionPreset: true,
  },
  'requirements-interactive': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'spec-critic': { action: 'agent-prompt', forwardsPermissionPreset: false },
  'spec-gatherer': { action: 'agent-prompt', forwardsPermissionPreset: false },
  'spec-quick': { action: 'agent-prompt', forwardsPermissionPreset: false },
  'spec-researcher': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'spec-validation': {
    action: 'agent-prompt',
    forwardsPermissionPreset: false,
  },
  'spec-writer': { action: 'agent-prompt', forwardsPermissionPreset: false },
};

export const CLOUD_RUN_REPOSITORY_MODEL_INPUTS: Readonly<
  Record<string, { readonly input: string; readonly runnerDefault: string }>
> = {
  'git-commit-push': { input: 'commit_model', runnerDefault: 'haiku' },
  'github-create-pr': { input: 'pr_model', runnerDefault: 'sonnet' },
};

export const CLOUD_RUN_HOST_ACTIONS: ReadonlySet<string> = new Set([
  'create-bot-entry',
  'create-project-entry',
  'create-worktree',
  'github-publish-review',
  'move-to-group',
  'send-agent-message',
  'wait-for-agent-reply',
]);

export const CLOUD_RUN_BUNDLED_ACTIONS_OUTSIDE_GLOBAL: ReadonlySet<string> =
  new Set([
    'discover-review-tracks',
    'git-commit-push',
    'git-workspace-details',
    'github-create-pr',
    'github-fetch-branch-pr',
    'github-post-review-comment',
    'github-publish-review',
  ]);

export const CLOUD_RUN_BUNDLED_ACTIONS_OUTSIDE_DIRECTORY: ReadonlySet<string> =
  new Set(['git-commit-push', 'github-create-pr']);

const BOT_TARGET_ACTIONS: ReadonlySet<string> = new Set([
  'move-to-group',
  'send-agent-message',
  'wait-for-agent-reply',
]);

const MEMORY_PATH_INPUTS: Readonly<Record<string, string>> = {
  memory: 'db_path',
  'memory-read': 'file',
  'memory-write': 'file',
};

const SEND_DESKTOP_FILE_INPUTS = [
  'attachment_paths',
  'attachment_prompt_contexts',
  'file_references',
] as const;

const SEND_APP_RESOLVED_INPUTS = ['model', 'plugin_collection_id'] as const;

const WINDOWS_SHELLS: ReadonlySet<ShellType> = new Set([
  'pwsh',
  'powershell',
  'cmd',
]);

const MESSAGES: Readonly<Record<CloudRunRefusalReason, string>> = {
  child_pipeline:
    "Cloud runs start another workflow in a folder of the run only where the run itself runs. Remove the step's target, or target a worktree, or run the workflow on This computer.",
  model_action:
    'Cloud runs start agents only through the bundled agent actions. Use agent-prompt for this step, or run the workflow on This computer.',
  dynamic_action:
    "An expression can't choose a step's action. Name the action in uses, and choose between steps with if.",
  dynamic_model:
    "Cloud runs can't use a model chosen by an expression. Name the model in this step.",
  model_alias:
    "Cloud runs can't use a model alias that names an Agent or has no default model. Name the model in this step, or run the workflow on This computer.",
  plugin_collections:
    "Cloud runs can't load this plugin collection. Remove it, or run the workflow on This computer.",
  host_paths:
    'This message attaches files from your computer. Put the text in text or text_file, attach files from the run folder with attachments, or run the workflow on This computer.',
  host_inputs:
    "Cloud runs can't send a message with its own model or plugin collection yet. Remove its model and plugin collection, or run the workflow on This computer.",
  unresolved_action: "Cloud runs can't find this action.",
  action_scope:
    'This action runs only in a folder or worktree. Run the workflow in a project or worktree.',
  orchestrator: 'Bots only run in the desktop app.',
  desktop_path: 'This step uses a folder on your computer.',
  windows_shell: "Cloud runs use Linux, which doesn't have this shell.",
  local_state:
    'Files listed in local_state stay on the computer that owns them.',
  local_runtime:
    "This workflow needs Ollama, which runs on your computer and can't be reached from the cloud.",
  run_scope:
    "This workflow doesn't run as a global workflow. Run it in a project or worktree.",
  desktop_browser:
    'This step uses the in-app browser, which only the desktop app has. Run the workflow on This computer.',
};

const RUN_SCOPE_MESSAGES: Readonly<Record<PipelineExecutionScope, string>> = {
  global: MESSAGES.run_scope,
  directory:
    "This workflow doesn't run in a project folder. Run it in a worktree, or as a global workflow if it allows that.",
  worktree:
    "This workflow doesn't run in a worktree. Run it in a project folder, or as a global workflow if it allows that.",
};

const WORKTREE_ACTION_MESSAGE =
  'This action runs only in a worktree. Run the workflow in a worktree.';

const BUILTIN_PREFIX = 'builtin/';

function isExpression(value: unknown): boolean {
  return typeof value === 'string' && value.includes('${{');
}

const MATRIX_MODEL_REFERENCE =
  /^\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;

export function matrixModelAxisOf(value: string): string | null {
  return MATRIX_MODEL_REFERENCE.exec(value.trim())?.[1] ?? null;
}

export type CloudMatrixAxisValues =
  | { readonly kind: 'static'; readonly values: readonly string[] }
  | { readonly kind: 'run_time' };

export function cloudMatrixAxisValues(
  jobId: string,
  job: Pick<Job, 'strategy'>,
  axis: string,
): CloudMatrixAxisValues | null {
  if (job.strategy === undefined) return null;
  try {
    const strategy = normalizeMatrixStrategy(jobId, job.strategy);
    if (strategy === undefined) return null;
    if (strategy.dynamic) return { kind: 'run_time' };
    const values: string[] = [];
    for (const variant of expandStaticMatrix(jobId, strategy)) {
      const value = Object.prototype.hasOwnProperty.call(variant, axis)
        ? variant[axis]
        : '';
      if (typeof value === 'object' && value !== null) return null;
      const text = value === null ? '' : String(value).trim();
      if (!values.includes(text)) values.push(text);
    }
    return { kind: 'static', values };
  } catch {
    return null;
  }
}

function bundledActionName(uses: string): string | null {
  const segments = uses
    .slice(BUILTIN_PREFIX.length)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
}

function isDesktopPath(value: unknown): boolean {
  if (typeof value !== 'string' || isExpression(value)) return false;
  const path = value.trim().replace(/\\/g, '/');
  return (
    path.startsWith('/') ||
    path.startsWith('~') ||
    /^[A-Za-z]:/.test(path) ||
    escapesItsFolder(path)
  );
}

function escapesItsFolder(path: string): boolean {
  let depth = 0;
  for (const segment of path.split('/')) {
    if (segment === '..') depth -= 1;
    else if (segment !== '' && segment !== '.') depth += 1;
    if (depth < 0) return true;
  }
  return false;
}

interface StepAt {
  readonly jobId: string;
  readonly stepIndex: number;
  readonly step: Step;
}

interface JobStepAt extends StepAt {
  readonly job: Pick<Job, 'strategy'>;
}

type At = StepAt | { readonly jobId: string };

type Refuse = (
  reason: CloudRunRefusalReason,
  parityId: string,
  at?: At,
  message?: string,
) => void;

function checkHostAction(name: string, at: StepAt, refuse: Refuse): void {
  const input = at.step.with ?? {};
  if (name === 'create-bot-entry') refuse('orchestrator', 'R4', at);
  if (BOT_TARGET_ACTIONS.has(name) && input.bot_id !== undefined)
    refuse('orchestrator', 'R4', at);
  if (name !== 'send-agent-message') return;
  if (SEND_DESKTOP_FILE_INPUTS.some((key) => input[key] !== undefined))
    refuse('host_paths', 'R11', at);
  if (SEND_APP_RESOLVED_INPUTS.some((key) => input[key] !== undefined))
    refuse('host_inputs', 'CP-32', at);
}

export function cloudModelAliasOf(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string,
):
  | { readonly base: string; readonly pluginCollectionId?: string }
  | null
  | undefined {
  const alias = pipeline.model_aliases?.find(
    (candidate) => candidate.id.trim() === model.trim(),
  );
  if (alias === undefined) return undefined;
  const defaults = alias.defaults;
  if (defaults === undefined || 'agent_id' in defaults) return null;
  const written = String(defaults.base).trim();
  const base = Object.prototype.hasOwnProperty.call(
    STATIC_MODEL_REFERENCE_ALIASES,
    written,
  )
    ? (STATIC_MODEL_REFERENCE_ALIASES[written] ?? written)
    : written;
  if (base === '' || base.startsWith(AGENT_MODEL_PREFIX)) return null;
  const collection = defaults.plugin_collection_id?.trim();
  return {
    base,
    ...(collection !== undefined &&
      collection !== '' && {
        pluginCollectionId: collection,
      }),
  };
}

export const CLOUD_RUN_ALIAS_MODEL_ACTIONS: ReadonlySet<string> = new Set([
  'agent-prompt',
  'agent-resume',
]);

const ALIAS_ACTION_MESSAGE =
  'Cloud runs use model aliases only in agent-prompt and agent-resume steps. Name the model in this step, or run the workflow on This computer.';
const COLLECTION_ACTION_MESSAGE =
  'Cloud runs load a plugin collection only in agent-prompt and agent-resume steps. Remove it from this step, or run the workflow on This computer.';
const UNDECLARED_COLLECTION_MESSAGE =
  "This step names a plugin collection the workflow doesn't declare. Add it to plugin_collections, or remove it from this step.";

function checkRepositoryModel(
  pipeline: Pipeline,
  at: JobStepAt,
  refuse: Refuse,
  input: string,
): void {
  const inputs = at.step.with ?? {};
  if (inputs.plugin_collection_id !== undefined)
    refuse('plugin_collections', 'CP-25', at, COLLECTION_ACTION_MESSAGE);
  const model = inputs[input] === undefined ? '' : String(inputs[input]);
  for (const value of writtenModelsOf(at, model, refuse)) {
    const alias = cloudModelAliasOf(pipeline, value);
    if (alias === null) refuse('model_alias', 'CP-25', at);
    else if (alias !== undefined)
      refuse('model_alias', 'CP-25', at, ALIAS_ACTION_MESSAGE);
  }
}

function writtenModelsOf(
  at: JobStepAt,
  model: string,
  refuse: Refuse,
): readonly string[] {
  if (!isExpression(model)) return [model];
  const axis = matrixModelAxisOf(model);
  const values =
    axis === null ? null : cloudMatrixAxisValues(at.jobId, at.job, axis);
  if (values === null) {
    refuse('dynamic_model', 'G4', at);
    return [];
  }
  if (values.kind === 'run_time') return [];
  if (values.values.some(isExpression)) {
    refuse('dynamic_model', 'G4', at);
    return [];
  }
  return values.values;
}

function checkModelAction(
  pipeline: Pipeline,
  at: JobStepAt,
  refuse: Refuse,
  action: string,
  composite: boolean,
): void {
  const input = at.step.with ?? {};
  const model = input.model === undefined ? '' : String(input.model);
  const collection = composite ? undefined : input.plugin_collection_id;
  if (collection !== undefined && !CLOUD_RUN_ALIAS_MODEL_ACTIONS.has(action))
    refuse('plugin_collections', 'CP-25', at, COLLECTION_ACTION_MESSAGE);
  else if (
    collection !== undefined &&
    !pipeline.plugin_collections?.some(
      ({ id }) => id.trim() === String(collection).trim(),
    )
  )
    refuse('plugin_collections', 'CP-25', at, UNDECLARED_COLLECTION_MESSAGE);
  for (const value of writtenModelsOf(at, model, refuse)) {
    const alias = cloudModelAliasOf(pipeline, value);
    if (alias === null) refuse('model_alias', 'CP-25', at);
    else if (alias !== undefined && !CLOUD_RUN_ALIAS_MODEL_ACTIONS.has(action))
      refuse('model_alias', 'CP-25', at, ALIAS_ACTION_MESSAGE);
  }
}

function checkStep(
  pipeline: Pipeline,
  at: JobStepAt,
  inheritedShell: ShellType | undefined,
  scope: PipelineExecutionScope,
  refuse: Refuse,
): void {
  const { step } = at;
  const shell = step.shell ?? inheritedShell;
  if (shell !== undefined && WINDOWS_SHELLS.has(shell))
    refuse('windows_shell', 'R7', at);
  if (isDesktopPath(step.working_directory) || isDesktopPath(step.with?.cwd))
    refuse('desktop_path', 'R5', at);
  const uses = step.uses;
  if (uses === undefined) {
    if (step.log_format_hint === 'agent') refuse('model_action', 'G3', at);
    return;
  }
  if (isExpression(uses)) {
    refuse('dynamic_action', 'G4', at);
    return;
  }
  const name = uses.startsWith(BUILTIN_PREFIX) ? bundledActionName(uses) : null;
  const verdict =
    name !== null &&
    Object.prototype.hasOwnProperty.call(CLOUD_RUN_BUNDLED_ACTIONS, name)
      ? CLOUD_RUN_BUNDLED_ACTIONS[name]
      : undefined;
  if (name === null || verdict === undefined) {
    refuse('unresolved_action', 'CP-29', at);
    return;
  }
  if (verdict !== 'portable') {
    refuse(verdict, parityIdOf(verdict), at);
    return;
  }
  if (name === 'run-pipeline' && step.target?.scope === 'directory') {
    refuse('child_pipeline', 'G2', at);
    return;
  }
  if (
    scope === 'global' &&
    CLOUD_RUN_BUNDLED_ACTIONS_OUTSIDE_GLOBAL.has(name)
  ) {
    refuse('action_scope', 'CP-29', at);
    return;
  }
  if (
    scope === 'directory' &&
    CLOUD_RUN_BUNDLED_ACTIONS_OUTSIDE_DIRECTORY.has(name)
  ) {
    refuse('action_scope', 'CP-29', at, WORKTREE_ACTION_MESSAGE);
    return;
  }
  const memoryPathInput = Object.prototype.hasOwnProperty.call(
    MEMORY_PATH_INPUTS,
    name,
  )
    ? MEMORY_PATH_INPUTS[name]
    : undefined;
  if (
    memoryPathInput !== undefined &&
    isDesktopPath(step.with?.[memoryPathInput])
  ) {
    refuse('desktop_path', 'R5', at);
    return;
  }
  if (CLOUD_RUN_HOST_ACTIONS.has(name)) checkHostAction(name, at, refuse);
  else if (
    Object.prototype.hasOwnProperty.call(
      CLOUD_RUN_REPOSITORY_MODEL_INPUTS,
      name,
    )
  )
    checkRepositoryModel(
      pipeline,
      at,
      refuse,
      CLOUD_RUN_REPOSITORY_MODEL_INPUTS[name]?.input ?? '',
    );
  else if (CLOUD_RUN_PORTABLE_MODEL_ACTIONS.has(name))
    checkModelAction(pipeline, at, refuse, name, false);
  else if (
    Object.prototype.hasOwnProperty.call(
      CLOUD_RUN_COMPOSITE_MODEL_ACTIONS,
      name,
    )
  )
    checkModelAction(
      pipeline,
      at,
      refuse,
      CLOUD_RUN_COMPOSITE_MODEL_ACTIONS[name]?.action ?? '',
      true,
    );
  else if (step.log_format_hint === 'agent') refuse('model_action', 'G3', at);
}

function parityIdOf(reason: CloudRunRefusalReason): string {
  switch (reason) {
    case 'child_pipeline':
      return 'G2';
    case 'model_action':
      return 'G3';
    case 'dynamic_action':
    case 'dynamic_model':
      return 'G4';
    default:
      return 'CP-29';
  }
}

export interface CloudRunPreflightOptions {
  readonly scope?: PipelineExecutionScope;
}

export function preflightCloudRun(
  pipeline: Pipeline,
  options: CloudRunPreflightOptions = {},
): readonly CloudRunRefusal[] {
  const scope = options.scope ?? 'global';
  const refusals: CloudRunRefusal[] = [];
  const refuse: Refuse = (reason, parityId, at, message) => {
    refusals.push({
      reason,
      parityId,
      message: message ?? MESSAGES[reason],
      ...(at === undefined ? {} : { jobId: at.jobId }),
      ...(at === undefined || !('step' in at)
        ? {}
        : {
            stepIndex: at.stepIndex,
            ...(at.step.uses === undefined ? {} : { uses: at.step.uses }),
          }),
    });
  };
  if (
    !executionContextSatisfies(
      normalizePipelineScopes(pipeline.scope, 'scope'),
      scope,
    )
  )
    refuse('run_scope', 'CP-29', undefined, RUN_SCOPE_MESSAGES[scope]);
  if ((pipeline.local_state?.length ?? 0) > 0) refuse('local_state', 'R8');
  if (
    Array.isArray(pipeline.dependencies) &&
    pipeline.dependencies.some(
      (dependency) => dependency.kind === 'local_runtime',
    )
  )
    refuse('local_runtime', 'R3');
  if (isDesktopPath(pipeline.defaults?.run?.working_directory))
    refuse('desktop_path', 'R5');
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const shell = job.defaults?.run?.shell ?? pipeline.defaults?.run?.shell;
    if (isDesktopPath(job.defaults?.run?.working_directory))
      refuse('desktop_path', 'R5', { jobId });
    if (!Array.isArray(job.steps)) continue;
    for (const [stepIndex, step] of job.steps.entries())
      checkStep(
        pipeline,
        { jobId, job, stepIndex, step },
        shell,
        scope,
        refuse,
      );
  }
  return refusals;
}
