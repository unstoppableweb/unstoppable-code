import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  findVariableThatSteersClaude,
  hasDaemonAgentSteps,
  LOADS_CODE_INTO_NODE,
  readDaemonAgentSteps,
  type DaemonAgentStepsReading,
} from '@canopy/execution-engine/node/pipelines/daemon-agent-steps';
import type {
  WorkerPipelineExecutionStartParams,
  WorkerPipelineHostLaunch,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { isNativeClaudeModel } from './agent-host-worker';
import { anotherLoginIn } from './agent-self-custody-claude';
import {
  AGENT_STEPS_WITHOUT_APP,
  DaemonAgentStepRefusedError,
  type DaemonAgentStepRefusalCode,
} from './pipeline-agent-refusals';

export const hasAgentSteps = (launch: WorkerPipelineHostLaunch): boolean =>
  hasDaemonAgentSteps(launch);

type Environment = Readonly<Record<string, string | undefined>>;

export interface DaemonAgentRunRequest {
  readonly params: Pick<
    WorkerPipelineExecutionStartParams,
    'owner' | 'workspaceId'
  >;
  readonly launch: WorkerPipelineHostLaunch;
  readonly processEnvironment: Environment;
}

export interface DaemonAgentStepWork {
  readonly owner: WorkOwner;
  readonly project: { readonly projectId: string; readonly folder: string };
  readonly runFolder: string;
  readonly agent: typeof AGENT_STEPS_WITHOUT_APP.harness;
  readonly model: string;
}

const APP_LAUNCH_MEMBERS = [
  'providerBinaries',
  'modelCatalog',
  'modelConfig',
  'modelAliasPreferences',
  'modelAliasResolutions',
  'pluginCollectionPreferences',
  'pluginCollectionSnapshots',
  'codexPlugins',
  'codexEnvironment',
  'runtimeModels',
  'modelProviders',
  'modelTurns',
  'claudeWorkerStrictMcp',
  'nativeRouteEvidence',
  'nativeStartSetup',
  'precommitHooks',
  'repositoryActions',
  'childWorkflows',
  'parent',
] as const satisfies readonly (keyof WorkerPipelineHostLaunch)[];

const REFUSED_STEPS: Readonly<
  Partial<
    Record<
      Extract<DaemonAgentStepsReading, { kind: 'refused' }>['reason'],
      DaemonAgentStepRefusalCode
    >
  >
> = {
  model_provider: 'agent_unsupported',
  dynamic_model: 'model_undecided',
  model_alias: 'model_alias_unsupported',
  plugin_collections: 'plugins_unsupported',
};

const CLAUDE_FOLDER_VARIABLE = /^(?:HOME|CLAUDE_CONFIG_DIR)$/i;
const CLAUDE_ROUTE_VARIABLE = /^ANTHROPIC_/i;

const asText = (environment: Values): Environment =>
  Object.fromEntries(
    Object.entries(environment).map(([name, value]) => [
      name,
      value === undefined ? undefined : String(value),
    ]),
  );

type Values = Readonly<Record<string, string | number | boolean | undefined>>;

export function findClaudeAccountVariable(
  environment: Values,
): string | undefined {
  return Object.entries(asText(environment)).find(
    ([name, value]) =>
      CLAUDE_FOLDER_VARIABLE.test(name) ||
      (CLAUDE_ROUTE_VARIABLE.test(name) && (value ?? '').trim() !== '') ||
      anotherLoginIn({ [name]: value }) !== null,
  )?.[0];
}

function findCallerAccountVariable(
  sent: Environment,
  own: Environment,
): string | undefined {
  const { HOME: home, ...rest } = sent;
  return home !== undefined && home !== own.HOME
    ? 'HOME'
    : findClaudeAccountVariable(rest);
}

function requireNone(
  code: 'account_variable_unsupported' | 'step_variable_unsupported',
  found: readonly (string | undefined)[],
): void {
  const variable = found.find((name) => name !== undefined);
  if (variable !== undefined)
    throw new DaemonAgentStepRefusedError(code, { variable });
}

function requireKnownClaudeModels(
  launch: WorkerPipelineHostLaunch,
): ReadonlySet<string> {
  const read = readDaemonAgentSteps(launch);
  if (read.kind === 'refused')
    throw new DaemonAgentStepRefusedError(
      REFUSED_STEPS[read.reason] ?? 'step_unsupported',
      { step: read.step },
    );
  const models = new Set<string>();
  for (const { harness, model } of read.models) {
    if (model === null)
      throw new DaemonAgentStepRefusedError('model_undecided');
    if (
      harness !== AGENT_STEPS_WITHOUT_APP.harness ||
      !isNativeClaudeModel(model)
    )
      throw new DaemonAgentStepRefusedError('agent_unsupported');
    models.add(model);
  }
  if (read.undecidedModels > 0)
    throw new DaemonAgentStepRefusedError('model_undecided');
  requireNone(
    'account_variable_unsupported',
    read.environments.map(findClaudeAccountVariable),
  );
  requireNone(
    'step_variable_unsupported',
    [launch.env, launch.secretEnv, ...read.agentEnvironments].map(
      (environment) => findVariableThatSteersClaude(asText(environment)),
    ),
  );
  return models;
}

export function checkDaemonAgentSteps(
  { params, launch, processEnvironment }: DaemonAgentRunRequest,
  service: {
    readonly os: PlatformOperatingSystem;
    readonly environment: Environment;
  },
): readonly DaemonAgentStepWork[] {
  if (service.os !== AGENT_STEPS_WITHOUT_APP.os)
    throw new DaemonAgentStepRefusedError('system_unsupported');
  if (APP_LAUNCH_MEMBERS.some((member) => launch[member] !== undefined))
    throw new DaemonAgentStepRefusedError('launch_unsupported');
  const owner = parseWorkspaceContext(params.owner);
  if (owner === null) throw new DaemonAgentStepRefusedError('owner_unknown');
  if (owner.kind !== 'personal')
    throw new DaemonAgentStepRefusedError('organization_unsupported');
  if (params.workspaceId === null)
    throw new DaemonAgentStepRefusedError('project_required');
  requireNone('account_variable_unsupported', [
    findClaudeAccountVariable(launch.env),
    findClaudeAccountVariable(launch.secretEnv),
    findCallerAccountVariable(processEnvironment, service.environment),
  ]);
  requireNone('step_variable_unsupported', [
    LOADS_CODE_INTO_NODE.find(
      (name) =>
        (processEnvironment[name] ?? '').trim() !== '' &&
        processEnvironment[name] !== service.environment[name],
    ),
  ]);
  const project = {
    projectId: params.workspaceId,
    folder: launch.repoPath ?? launch.cwd,
  };
  return Array.from(requireKnownClaudeModels(launch), (model) => ({
    owner,
    project,
    runFolder: launch.cwd,
    agent: AGENT_STEPS_WITHOUT_APP.harness,
    model,
  }));
}
