import { realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSea as nodeIsSea } from 'node:sea';
import { locatePackagedBinary } from '@canopy/core-platform/packaged-runtime';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import {
  ClaudeWorkerLaunchBinaryError,
  resolveClaudeWorkerLaunchBinaries,
  type ResolveClaudeWorkerLaunchBinariesOptions,
} from './claude-worker-launch-env';
import { brandEnvPrefixesFor } from './hook-runs';
import { DaemonAgentStepRefusedError } from './pipeline-agent-refusals';
import { resolveDaemonBundledSkillsDir } from './plugin-reads';
import type { DaemonPreferenceModelPins } from './preference-model-facts';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

export type DaemonAgentStepSupply = Required<
  Pick<
    WorkerPipelineHostLaunch,
    | 'bundledActionsDir'
    | 'bundledResourcesDir'
    | 'modelCatalog'
    | 'nodeProcess'
    | 'providerBinaries'
  >
>;

export interface DaemonAgentSupplyOptions extends Pick<
  ResolveClaudeWorkerLaunchBinariesOptions,
  | 'os'
  | 'dataRoot'
  | 'environment'
  | 'isSea'
  | 'execPath'
  | 'argv1'
  | 'verifyNodeRuntime'
> {
  readonly arch: string;
  readonly brandId: string;
  readonly bundledActionsDir: string;
}

function shippedModelCatalog({
  aliases,
  models,
}: DaemonPreferenceModelPins): DaemonAgentStepSupply['modelCatalog'] {
  const idsOf = (harness: 'claude' | 'codex'): string[] =>
    models.flatMap((pin) => (pin.harness === harness ? [pin.id] : []));
  const claudeModels = idsOf('claude');
  const codexModels = idsOf('codex');
  return {
    CLAUDE_MODELS: JSON.stringify(claudeModels),
    CODEX_MODELS: JSON.stringify(codexModels),
    MODEL_ALIASES: JSON.stringify(aliases),
    MODEL_CATALOG: JSON.stringify({
      version: 1,
      claudeModels,
      codexModels,
      policyModelIds: Object.fromEntries(
        models.map(({ id, gatewayId }) => [id, gatewayId ?? id]),
      ),
      ollamaModels: [],
      aiGatewayModels: [],
      gatewayRoutes: [],
      modelAliases: aliases,
    }),
    MODEL_HARNESS_ASSIGNMENTS: JSON.stringify({ revision: 0, assignments: [] }),
    MODEL_THINKING_LEVELS: JSON.stringify(
      Object.fromEntries(
        models.flatMap(({ id, thinkingLevels }) =>
          thinkingLevels ? [[id, thinkingLevels]] : [],
        ),
      ),
    ),
  };
}

async function findPrograms({
  arch,
  brandId,
  bundledActionsDir: _actions,
  ...options
}: DaemonAgentSupplyOptions): Promise<
  Pick<DaemonAgentStepSupply, 'providerBinaries' | 'nodeProcess'>
> {
  void _actions;
  const isSea = options.isSea ?? nodeIsSea();
  const execPath = options.execPath ?? process.execPath;
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1];
  const codex = await locatePackagedBinary('codex', {
    isSea,
    execPath,
    argv1,
    cwd: process.cwd(),
    platform: options.os,
    arch,
  });
  if (codex === null) throw new DaemonAgentStepRefusedError('program_missing');
  try {
    const { claudeBinaryPath, nodeExecutablePath } =
      await resolveClaudeWorkerLaunchBinaries({
        ...options,
        arch,
        isSea,
        execPath,
        argv1,
        brand: {
          envCandidates: (suffix) =>
            brandEnvPrefixesFor(brandId).map((prefix) => `${prefix}_${suffix}`),
        },
      });
    return {
      providerBinaries: { claude: claudeBinaryPath, codex },
      nodeProcess: { command: nodeExecutablePath },
    };
  } catch (cause) {
    if (cause instanceof ClaudeWorkerLaunchBinaryError)
      throw new DaemonAgentStepRefusedError('program_missing', { cause });
    throw cause;
  }
}

async function findResources({
  brandId,
  environment,
  execPath,
  argv1,
}: DaemonAgentSupplyOptions): Promise<string> {
  const skills = resolveDaemonBundledSkillsDir({
    brandId,
    env: { ...environment },
    ...(execPath !== undefined && { execPath }),
    ...(argv1 !== undefined && { entryScriptPath: argv1 }),
  });
  try {
    if (skills !== undefined && (await stat(skills)).isDirectory())
      return dirname(skills);
  } catch (cause) {
    throw new DaemonAgentStepRefusedError('resources_missing', { cause });
  }
  throw new DaemonAgentStepRefusedError('resources_missing');
}

export async function findDaemonAgentActions({
  bundledActionsDir,
}: Pick<DaemonAgentSupplyOptions, 'bundledActionsDir'>): Promise<string> {
  try {
    const folder = await realpath(bundledActionsDir);
    if ((await stat(join(folder, 'agent-prompt'))).isDirectory()) return folder;
  } catch (cause) {
    throw new DaemonAgentStepRefusedError('resources_missing', { cause });
  }
  throw new DaemonAgentStepRefusedError('resources_missing');
}

export async function supplyDaemonAgentSteps(
  options: DaemonAgentSupplyOptions,
): Promise<DaemonAgentStepSupply> {
  const [programs, bundledActionsDir, bundledResourcesDir] = await Promise.all([
    findPrograms(options),
    findDaemonAgentActions(options),
    findResources(options),
  ]);
  return {
    ...programs,
    bundledActionsDir,
    bundledResourcesDir,
    modelCatalog: shippedModelCatalog(DAEMON_PREFERENCE_MODEL_PINS),
  };
}
