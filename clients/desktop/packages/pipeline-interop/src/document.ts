export type {
  PipelineExecutionScope,
  PipelineTriggerType,
} from '@canopy/protocol/pipelines';
import type {
  PipelineDependency,
  PipelineDependencyInput,
} from '@canopy/protocol/pipelines';
import type {
  PipelineExecutionScope,
  PipelineTriggerType,
} from '@canopy/protocol/pipelines';
import type { PipelineSandboxHint } from './sandbox-size';
import type {
  ShareableClaudePluginRef,
  ShareableCodexPluginRef,
  ShareableDynamicPluginRef,
  ShareableSkillRef,
} from '@canopy/protocol/plugins';

export type PipelineScopeConfig =
  | PipelineExecutionScope
  | PipelineExecutionScope[];

export type PipelineScalar = string | number | boolean;

export type PipelineIntegerOrExpression = number | string;

export type PipelineJsonValue =
  | null
  | string
  | number
  | boolean
  | PipelineJsonValue[]
  | { [key: string]: PipelineJsonValue };

export type PipelineMatrixCombination = Record<string, PipelineJsonValue>;

export type PipelineMatrixAxis = PipelineJsonValue[] | string;

export type PipelineMatrixDefinition =
  | string
  | Record<string, PipelineMatrixAxis | PipelineMatrixCombination[] | string>;

export interface JobStrategy {
  matrix: PipelineMatrixDefinition;
  fail_fast?: boolean;
  max_parallel?: number;
}

export type ShellType =
  | 'bash'
  | 'sh'
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'python'
  | 'node'
  | 'tsx';

export type LogFormatHint = 'agent';

export function parseLogFormatHint(
  value: unknown,
  location: string,
): LogFormatHint | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== 'string') {
    throw new Error(`${location} log_format_hint must be a string`);
  }

  const normalized = value.trim();
  switch (normalized) {
    case 'agent':
      return 'agent';
    default:
      throw new Error(
        `${location} log_format_hint "${String(value)}" is not supported. Supported values: agent`,
      );
  }
}

export interface RunDefaults {
  shell?: ShellType;
  working_directory?: string;
}

export interface PipelineDefaults {
  run?: RunDefaults;
}

export type PipelineRunTarget =
  | { scope: 'inherit' }
  | { scope: 'global' }
  | { scope: 'directory'; path?: string }
  | {
      scope: 'worktree';
      workspace_id: string;
      worktree: { id: string };
    };

export interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  target?: PipelineRunTarget;
  log_format_hint?: LogFormatHint;
  shell?: ShellType;
  with?: Record<string, PipelineScalar>;
  env?: Record<string, PipelineScalar>;
  continue_on_error?: boolean;
  timeout_minutes?: number;
  working_directory?: string;
  skip_on_missing_action?: boolean;
}

export interface Job {
  name?: string;
  needs?: string | string[];
  if?: string;
  env?: Record<string, PipelineScalar>;
  defaults?: PipelineDefaults;
  outputs?: Record<string, string>;
  timeout_minutes?: number;
  max_retries?: number;
  max_iterations?: PipelineIntegerOrExpression;
  continue_on_error?: boolean | string;
  strategy?: JobStrategy;
  isolation?: 'shared' | 'read_only';
  steps: Step[];
}

export interface NormalizedStep {
  id: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  target?: PipelineRunTarget;
  log_format_hint?: LogFormatHint;
  shell: ShellType;
  with?: Record<string, PipelineScalar>;
  env?: Record<string, PipelineScalar>;
  continue_on_error: boolean;
  timeout_minutes: number;
  working_directory?: string;
  skip_on_missing_action: boolean;
}

export interface NormalizedJob {
  name: string;
  needs: string[];
  if?: string;
  env?: Record<string, PipelineScalar>;
  outputs?: Record<string, string>;
  timeout_minutes: number;
  max_retries: number;
  max_iterations?: number;
  max_iterations_expression?: string;
  continue_on_error: boolean;
  continue_on_error_expression?: string;
  strategy?: NormalizedMatrixStrategy;
  isolation?: 'read_only';
  steps: NormalizedStep[];
}

export interface NormalizedMatrixStrategy {
  matrix: PipelineMatrixDefinition;
  fail_fast: boolean;
  max_parallel?: number;
  dynamic: boolean;
}

export interface NormalizedPipeline {
  name: string;
  description?: string;
  icon?: string;
  version?: string;
  scope: PipelineExecutionScope[];
  trigger_inputs?: Partial<
    Record<PipelineTriggerType, Record<string, PipelineInputDef>>
  >;
  inputs?: Record<string, PipelineInputDef>;
  env?: Record<string, PipelineScalar>;
  jobs: Record<string, NormalizedJob>;
  plugin_collections?: PipelinePluginCollection[];
  model_aliases?: PipelineModelAlias[];
  dependencies?: NormalizedPipelineDependency[];
  assets?: NormalizedPipelineAssetDeclaration[];
  local_state?: string[];
  interrupted_runs?: 'supersede';
}

export type PipelineInterruptedRunsPolicy = 'keep' | 'supersede';

export interface PipelineDependencyAffectedStep {
  job_id: string;
  step_id: string;
}

export type NormalizedPipelineDependency = PipelineDependency & {
  origin: 'manifest' | 'plugin_collection';
  scope: 'pipeline' | 'steps';
  affected_steps: PipelineDependencyAffectedStep[];
  plugin_collection_default_key?: string;
};

export interface PipelineDispatchTrigger {
  inputs?: Record<string, PipelineInputDef>;
}

export interface PipelinePlanReadyTrigger {
  inputs?: Record<string, PipelineInputDef>;
}

export interface PipelineTaskReadyTrigger {
  inputs?: Record<string, PipelineInputDef>;
}

export interface PipelineWorkflowTrigger {
  inputs?: Record<string, PipelineInputDef>;
}

export interface PipelineTriggerConfig {
  dispatch?: PipelineDispatchTrigger;
  plan_ready?: PipelinePlanReadyTrigger;
  task_ready?: PipelineTaskReadyTrigger;
  workflow?: PipelineWorkflowTrigger;
}

export type PipelineTrigger = PipelineTriggerType | PipelineTriggerConfig;

export function getTriggerTypes(
  trigger: PipelineTrigger | undefined | null,
): PipelineTriggerType[] {
  if (trigger == null) {
    return ['dispatch'];
  }

  const rawTypes: PipelineTriggerType[] = [];
  if (typeof trigger === 'string') {
    rawTypes.push(trigger);
  } else {
    if (trigger.dispatch !== undefined) {
      rawTypes.push('dispatch');
    }
    if (trigger.plan_ready !== undefined) {
      rawTypes.push('plan_ready');
    }
    if (trigger.task_ready !== undefined) {
      rawTypes.push('task_ready');
    }
    if (trigger.workflow !== undefined) {
      rawTypes.push('workflow');
    }
  }

  return Array.from(new Set(rawTypes));
}

export function getTriggerInputDefs(
  trigger: PipelineTrigger | undefined | null,
  type: PipelineTriggerType,
): Record<string, PipelineInputDef> | undefined {
  if (trigger == null || typeof trigger === 'string') {
    return undefined;
  }

  const triggerConfig = trigger[type];
  if (!triggerConfig || typeof triggerConfig !== 'object') {
    return undefined;
  }

  return triggerConfig.inputs;
}

export function setTriggerTypes(
  current: PipelineTrigger,
  nextTypes: PipelineTriggerType[],
): PipelineTrigger {
  const uniqueTypes = Array.from(new Set(nextTypes));

  if (uniqueTypes.length === 0) {
    return 'dispatch';
  }

  if (uniqueTypes.length === 1 && uniqueTypes[0] === 'dispatch') {
    const hasInputs =
      typeof current !== 'string' && current.dispatch?.inputs !== undefined;
    if (!hasInputs) {
      return 'dispatch';
    }
  }

  if (uniqueTypes.length === 1 && uniqueTypes[0] === 'plan_ready') {
    const existingPlanReady =
      typeof current !== 'string' ? current.plan_ready : undefined;
    if (existingPlanReady && Object.keys(existingPlanReady).length > 0) {
      return { plan_ready: existingPlanReady };
    }
    return 'plan_ready';
  }

  if (uniqueTypes.length === 1 && uniqueTypes[0] === 'task_ready') {
    const existingTaskReady =
      typeof current !== 'string' ? current.task_ready : undefined;
    if (existingTaskReady && Object.keys(existingTaskReady).length > 0) {
      return { task_ready: existingTaskReady };
    }
    return 'task_ready';
  }

  if (uniqueTypes.length === 1 && uniqueTypes[0] === 'workflow') {
    const existingWorkflow =
      typeof current !== 'string' ? current.workflow : undefined;
    if (existingWorkflow && Object.keys(existingWorkflow).length > 0) {
      return { workflow: existingWorkflow };
    }
    return 'workflow';
  }

  const config: PipelineTriggerConfig = {};

  if (uniqueTypes.includes('dispatch')) {
    const existingDispatch =
      typeof current !== 'string' ? current.dispatch : undefined;
    config.dispatch = existingDispatch ?? {};
  }

  if (uniqueTypes.includes('plan_ready')) {
    const existingPlanReady =
      typeof current !== 'string' ? current.plan_ready : undefined;
    config.plan_ready = existingPlanReady ?? {};
  }

  if (uniqueTypes.includes('task_ready')) {
    const existingTaskReady =
      typeof current !== 'string' ? current.task_ready : undefined;
    config.task_ready = existingTaskReady ?? {};
  }

  if (uniqueTypes.includes('workflow')) {
    const existingWorkflow =
      typeof current !== 'string' ? current.workflow : undefined;
    config.workflow = existingWorkflow ?? {};
  }

  return config;
}

export function setTriggerInputDefs(
  current: PipelineTrigger,
  type: PipelineTriggerType,
  inputs: Record<string, PipelineInputDef> | undefined,
): PipelineTrigger {
  const currentTypes = getTriggerTypes(current);
  const activeTypes: PipelineTriggerType[] = currentTypes.includes(type)
    ? currentTypes
    : [...currentTypes, type];

  const normalizedInputs =
    inputs && Object.keys(inputs).length > 0 ? inputs : undefined;

  const config: PipelineTriggerConfig = {};
  for (const t of activeTypes) {
    const existingInputs =
      t === type ? normalizedInputs : getTriggerInputDefs(current, t);
    if (t === 'dispatch') {
      config.dispatch = existingInputs ? { inputs: existingInputs } : {};
    } else if (t === 'plan_ready') {
      config.plan_ready = existingInputs ? { inputs: existingInputs } : {};
    } else if (t === 'task_ready') {
      config.task_ready = existingInputs ? { inputs: existingInputs } : {};
    } else if (t === 'workflow') {
      config.workflow = existingInputs ? { inputs: existingInputs } : {};
    }
  }

  if (activeTypes.length === 1) {
    const only = activeTypes[0];
    const onlyConfig = config[only];
    if (!onlyConfig?.inputs) {
      return only;
    }
  }

  return config;
}

export interface Pipeline {
  name: string;
  description?: string;
  icon?: string;
  version?: string;
  readonly?: boolean;
  scope?: PipelineScopeConfig;
  on: PipelineTrigger;
  env?: Record<string, PipelineScalar>;
  defaults?: PipelineDefaults;
  jobs: Record<string, Job>;
  plugin_collections?: PipelinePluginCollection[];
  model_aliases?: PipelineModelAlias[];
  dependencies?: PipelineDependencyInput[];
  assets?: PipelineAssetDeclaration[];
  local_state?: string[];
  sandbox?: PipelineSandboxHint;
  interrupted_runs?: PipelineInterruptedRunsPolicy;
}

export type PipelineAssetInstallMode = 'seed' | 'replace';

export interface PipelineAssetDeclaration {
  id: string;
  path: string;
  description?: string;
  required?: boolean;
  install?: PipelineAssetInstallMode;
}

export interface NormalizedPipelineAssetDeclaration {
  id: string;
  path: string;
  description?: string;
  required: boolean;
  install: PipelineAssetInstallMode;
}

export type PipelinePluginDefault =
  | (ShareableSkillRef & { required?: boolean })
  | (ShareableDynamicPluginRef & { required?: boolean })
  | (ShareableClaudePluginRef & { required?: boolean })
  | (ShareableCodexPluginRef & { required?: boolean });

export interface PipelinePluginCollection {
  id: string;
  name: string;
  description?: string;
  defaults: PipelinePluginDefault[];
}

export interface PipelineInlineModelAliasDefaults {
  base: string;
  instructions?: string;
  plugin_collection_id?: string;
}

export interface PipelineAgentModelAliasDefaults {
  agent_id: string;
  base?: string;
}

export type PipelineModelAliasDefaults =
  | PipelineInlineModelAliasDefaults
  | PipelineAgentModelAliasDefaults;

export interface PipelineModelAlias {
  id: string;
  name: string;
  description?: string;
  defaults?: PipelineModelAliasDefaults;
}

export type PipelineInputValue =
  | null
  | string
  | number
  | boolean
  | PipelineInputValue[]
  | { [key: string]: PipelineInputValue };

export type PauseInputType = 'string' | 'boolean' | 'number' | 'choice';

export type PipelineInputType = PauseInputType | 'json';

export const PIPELINE_INPUT_PICKERS = [
  'project',
  'task',
  'chat',
  'bot',
] as const;

export type PipelineInputPicker = (typeof PIPELINE_INPUT_PICKERS)[number];

export function isPipelineInputPicker(
  value: unknown,
): value is PipelineInputPicker {
  return PIPELINE_INPUT_PICKERS.some((picker) => picker === value);
}

export interface PipelineInputDef {
  description?: string;
  required?: boolean;
  default?: PipelineInputValue;
  type?: PipelineInputType;
  options?: string[];
  min?: number;
  max?: number;
  'hint-hide-ui-option'?: boolean;
  'hint-picker'?: PipelineInputPicker;
}

export function normalizeNeeds(needs?: string | string[]): string[] {
  if (!needs) return [];
  return Array.isArray(needs) ? needs : [needs];
}

export function getJobOrder(pipeline: Pipeline): string[] {
  const ordered: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const jobs = pipeline.jobs;

  function visit(jobId: string): void {
    if (visited.has(jobId)) return;
    if (visiting.has(jobId)) {
      throw new Error(`Cycle detected in pipeline jobs at "${jobId}"`);
    }

    const job = jobs[jobId];
    if (!job) {
      throw new Error(`Unknown job dependency "${jobId}"`);
    }

    visiting.add(jobId);
    for (const dependency of normalizeNeeds(job.needs)) {
      visit(dependency);
    }
    visiting.delete(jobId);
    visited.add(jobId);
    ordered.push(jobId);
  }

  for (const jobId of Object.keys(jobs)) {
    visit(jobId);
  }

  return ordered;
}
