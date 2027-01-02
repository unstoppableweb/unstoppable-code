import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ExecutionSecretSource,
  RedeemedExecutionSecrets,
} from '@canopy/core-runtime/node/execution-secrets';
import { PipelineEventJournal } from '@canopy/core-runtime/node/pipeline/execution/event-journal';
import {
  pipelineLaunchRefusedError,
  pipelinePortableLaunchRefusedError,
  pipelineStartFailedError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  createPipelineHostModule,
  type PipelineHostLaunch,
  type PipelineHostLauncherCommand,
  type PipelineHostMemoryBudget,
  type PipelineHostModule,
  type PipelineHostProcess,
  type PipelineRemoteOwner,
} from '@canopy/core-runtime/node/pipeline/host';
import type {
  WorkerPipelineExecutionStartParams,
  WorkerPipelineHostLaunch,
  WorkerPipelinePortableLaunch,
} from '@canopy/protocol/canopy-core';
import {
  normalizePipelineAssets,
  normalizePipelineLocalState,
} from '@canopy/pipeline-interop/assets';
import { predictPipelineHostRunTempRoot } from '../daemon-host/run-temp';
import {
  PipelineRunnerHandoffStore,
  type PipelineRunnerProviderStores,
} from './execution-handoff';
import { PipelineRunnerTranscriptStore } from './transcripts';
import {
  PipelineRunnerDataStore,
  type PipelineRunnerDataFolders,
} from './pipeline-data';
import {
  PipelineRunnerCapabilityStore,
  type PipelineRunnerMcpProxy,
} from './capabilities';

export interface PipelineRunnerLayout {
  readonly dataRoot: string;
  readonly checkout: string;
  readonly bundledActionsDir: string;
  readonly nodeRuntime: {
    readonly command: string;
    readonly env?: Readonly<Record<string, string>>;
  };
  readonly tsxCli?: string;
  readonly bundledResourcesDir?: string;
  readonly providerBinaries?: {
    readonly claude: string;
    readonly codex: string;
  };
  readonly codexEnvironment?: WorkerPipelineHostLaunch['codexEnvironment'];
  readonly processEnvironment: Readonly<Record<string, string>>;
  readonly providerStores?: PipelineRunnerProviderStores;
  readonly runTempRoot?: string;
}

async function realOrRefuse(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch {
    throw pipelineLaunchRefusedError();
  }
}

async function directory(value: string): Promise<string> {
  const real = await realOrRefuse(value);
  if (!(await stat(real)).isDirectory()) throw pipelineLaunchRefusedError();
  return real;
}

async function file(value: string): Promise<string> {
  const real = await realOrRefuse(value);
  if (!(await stat(real)).isFile()) throw pipelineLaunchRefusedError();
  return real;
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function pipelineDataMembers(
  snapshot: Readonly<Record<string, unknown>>,
  folders: PipelineRunnerDataFolders,
): Promise<
  Pick<WorkerPipelineHostLaunch, 'pipelineDataDir' | 'assetsDir' | 'assetPaths'>
> {
  let assets: ReturnType<typeof normalizePipelineAssets>;
  try {
    assets = normalizePipelineAssets(snapshot.assets);
  } catch (error) {
    throw pipelineStartFailedError(error);
  }
  const members: Pick<
    WorkerPipelineHostLaunch,
    'pipelineDataDir' | 'assetsDir' | 'assetPaths'
  > = { pipelineDataDir: folders.state, assetsDir: folders.assets };
  if (assets === undefined) return members;
  const assetPaths: Record<string, string> = {};
  for (const asset of assets) {
    const installed = path.join(folders.assets, asset.id);
    if (await isDirectory(installed)) assetPaths[asset.id] = installed;
    else if (asset.required)
      throw pipelineStartFailedError(
        new Error(
          `Pipeline asset "${asset.id}" is missing from this workflow's cloud data.`,
        ),
      );
    else assetPaths[asset.id] = '';
  }
  return { ...members, assetPaths };
}

export function createPipelineRunnerLaunchResolver(
  layout: PipelineRunnerLayout,
  data: PipelineRunnerDataStore = new PipelineRunnerDataStore(layout.dataRoot),
  handoffs?: Pick<PipelineRunnerHandoffStore, 'restoring' | 'noteLaunch'>,
  capabilities?: Pick<PipelineRunnerCapabilityStore, 'assertDelivered'>,
): (
  params: WorkerPipelineExecutionStartParams & {
    portableLaunch: WorkerPipelinePortableLaunch;
  },
  secrets: RedeemedExecutionSecrets,
) => Promise<PipelineHostLaunch> {
  return async (params, secrets): Promise<PipelineHostLaunch> => {
    const { portableLaunch: portable, secrets: _bindings, ...rest } = params;
    void _bindings;
    if (handoffs?.restoring(params.executionId))
      throw pipelineStartFailedError(
        new Error('This workflow run is still being restored.'),
      );
    capabilities?.assertDelivered(portable.pluginCollectionSnapshots);
    handoffs?.noteLaunch(params.executionId);
    if (portable.definition.pin.packageDigest !== null)
      throw pipelineLaunchRefusedError();
    let localState: string[] | undefined;
    try {
      localState = normalizePipelineLocalState(
        portable.definition.snapshot.local_state,
      );
    } catch {
      throw pipelineLaunchRefusedError();
    }
    if ((localState?.length ?? 0) > 0) throw pipelineLaunchRefusedError();
    const worktreeRun = params.runScope === 'worktree';
    if (
      worktreeRun
        ? params.workspaceId === null || params.worktreeId === null
        : params.workspaceId !== null || params.worktreeId !== null
    )
      throw pipelineLaunchRefusedError();
    const checkout =
      params.runScope === 'global' ? null : await directory(layout.checkout);
    const dataRoot = await directory(layout.dataRoot);
    const bundledActionsDir = await directory(layout.bundledActionsDir);
    const nodeCommand = await file(layout.nodeRuntime.command);
    const tsxRuntime =
      layout.tsxCli === undefined ? undefined : await file(layout.tsxCli);
    let providerBinaries: { claude: string; codex: string } | undefined;
    if (layout.providerBinaries) {
      const [claude, codex] = await Promise.all([
        file(layout.providerBinaries.claude),
        file(layout.providerBinaries.codex),
      ]);
      providerBinaries = { claude, codex };
    }
    const bundledResourcesDir =
      layout.bundledResourcesDir === undefined
        ? undefined
        : await directory(layout.bundledResourcesDir);
    const folders = await data.prepare(params.owner, params.pipelineId);
    const dataMembers = await pipelineDataMembers(
      portable.definition.snapshot,
      folders,
    );
    const { definition, delegationLease: _lease, ...members } = portable;
    void _lease;
    const launch: WorkerPipelineHostLaunch = {
      ...members,
      pipeline: definition.snapshot,
      cwd: checkout ?? dataRoot,
      ...(checkout !== null && { repoPath: checkout }),
      ...dataMembers,
      ...(checkout === null && { globalWorkspaceDir: folders.workspace }),
      bundledActionsDir,
      nodeProcess: {
        command: nodeCommand,
        ...(layout.nodeRuntime.env && { env: { ...layout.nodeRuntime.env } }),
      },
      secretEnv: { ...secrets.env },
      ...(tsxRuntime !== undefined && { tsxRuntime }),
      ...(providerBinaries && { providerBinaries }),
      ...(bundledResourcesDir !== undefined && { bundledResourcesDir }),
      ...(layout.codexEnvironment && {
        codexEnvironment: {
          environment: { ...layout.codexEnvironment.environment },
          logicalWorkspaceEnvironmentId:
            layout.codexEnvironment.logicalWorkspaceEnvironmentId,
        },
      }),
    };
    return {
      params: rest,
      launch,
      processEnvironment: { ...layout.processEnvironment },
    };
  };
}

export const PIPELINE_RUNNER_BUNDLE_LAYOUT = Object.freeze({
  hostEntries: 'execution-hosts',
  bundledResources: 'resources',
  bundledActions: path.join('resources', 'actions'),
  nodeRuntime: path.join('node', 'bin', 'node'),
  tsxCli: path.join('tsx', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  claude: path.join('bin', 'claude'),
  codex: path.join('bin', 'codex'),
  gh: path.join('bin', 'gh'),
  rtk: path.join('bin', 'rtk'),
  record: 'runner-bundle.json',
  runnerEntry: path.join('runner', 'pipeline-runner.js'),
  launcher: 'pipeline-runner',
});

export const PIPELINE_RUNNER_CODEX_ENVIRONMENT_ID = 'pipeline:cloud-runner';

export const PIPELINE_RUNNER_SETPRIV_PATHS: readonly string[] = Object.freeze([
  '/usr/bin/setpriv',
  '/bin/setpriv',
]);

export interface PipelineRunnerHostCommands {
  readonly shell: { readonly executable: string; readonly args: string[] };
  readonly codexMcpLauncher: PipelineHostLauncherCommand;
  readonly capabilitiesKept: 'no_setpriv' | null;
}

function holdsAmbientCapabilities(processStatus: string): boolean {
  const line = /^CapAmb:\s*([0-9a-fA-F]+)\s*$/m.exec(processStatus);
  return line !== null && /[1-9a-fA-F]/.test(line[1] ?? '');
}

export function pipelineRunnerHostCommands(options: {
  readonly daemon: string;
  readonly processStatus: string;
  readonly setpriv: string | undefined;
}): PipelineRunnerHostCommands {
  const codexMcpLauncher = { command: options.daemon, args: [] };
  if (!holdsAmbientCapabilities(options.processStatus))
    return {
      shell: { executable: options.daemon, args: [] },
      codexMcpLauncher,
      capabilitiesKept: null,
    };
  if (options.setpriv === undefined)
    return {
      shell: { executable: options.daemon, args: [] },
      codexMcpLauncher,
      capabilitiesKept: 'no_setpriv',
    };
  return {
    shell: {
      executable: options.setpriv,
      args: ['--inh-caps=-all', '--ambient-caps=-all', '--', options.daemon],
    },
    codexMcpLauncher,
    capabilitiesKept: null,
  };
}

export const PIPELINE_RUNNER_EVENT_JOURNAL = Object.freeze({
  maxEntries: 8_192,
  retainMs: 10 * 60_000,
});

export const PIPELINE_RUNNER_HOST_BUDGET = Object.freeze({
  heapMb: 1024,
  rssMb: 2048,
});

export function pipelineRunnerLayout(options: {
  readonly bundleRoot: string;
  readonly dataRoot: string;
  readonly checkout: string;
  readonly processEnvironment: Readonly<Record<string, string>>;
  readonly providerBinaries?: boolean;
}): PipelineRunnerLayout {
  const at = (member: string): string => path.join(options.bundleRoot, member);
  const providerStores = pipelineRunnerProviderStoresOf(
    options.processEnvironment,
  );
  const runTempRoot = pipelineRunnerRunTempRootOf(options.processEnvironment);
  return {
    dataRoot: options.dataRoot,
    checkout: options.checkout,
    bundledActionsDir: at(PIPELINE_RUNNER_BUNDLE_LAYOUT.bundledActions),
    bundledResourcesDir: at(PIPELINE_RUNNER_BUNDLE_LAYOUT.bundledResources),
    nodeRuntime: { command: at(PIPELINE_RUNNER_BUNDLE_LAYOUT.nodeRuntime) },
    tsxCli: at(PIPELINE_RUNNER_BUNDLE_LAYOUT.tsxCli),
    ...(options.providerBinaries && {
      providerBinaries: {
        claude: at(PIPELINE_RUNNER_BUNDLE_LAYOUT.claude),
        codex: at(PIPELINE_RUNNER_BUNDLE_LAYOUT.codex),
      },
      codexEnvironment: {
        environment: {},
        logicalWorkspaceEnvironmentId: PIPELINE_RUNNER_CODEX_ENVIRONMENT_ID,
      },
    }),
    processEnvironment: { ...options.processEnvironment },
    ...(providerStores && { providerStores }),
    ...(runTempRoot !== undefined && { runTempRoot }),
  };
}

export function pipelineRunnerRunTempRootOf(
  environment: Readonly<Record<string, string>>,
): string | undefined {
  const tmp = environment.TMPDIR;
  return predictPipelineHostRunTempRoot({
    tmpdir: tmp !== undefined && path.isAbsolute(tmp) ? tmp : '/tmp',
  });
}

export function pipelineRunnerProviderStoresOf(
  environment: Readonly<Record<string, string>>,
): PipelineRunnerProviderStores | undefined {
  const home = environment.HOME;
  if (home === undefined || !path.isAbsolute(home)) return undefined;
  const absolute = (value: string | undefined, fallback: string): string =>
    value !== undefined && path.isAbsolute(value) ? value : fallback;
  return {
    claude: absolute(environment.CLAUDE_CONFIG_DIR, path.join(home, '.claude')),
    codex: absolute(environment.CODEX_HOME, path.join(home, '.codex')),
  };
}

async function kindOf(target: string): Promise<'file' | 'directory' | null> {
  try {
    const stats = await stat(target);
    return stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

export async function verifyPipelineRunnerLayout(
  layout: PipelineRunnerLayout,
): Promise<readonly string[]> {
  const expected: [string, string, 'file' | 'directory'][] = [
    ['dataRoot', layout.dataRoot, 'directory'],
    ['checkout', layout.checkout, 'directory'],
    ['bundledActionsDir', layout.bundledActionsDir, 'directory'],
    ['nodeRuntime', layout.nodeRuntime.command, 'file'],
  ];
  if (layout.tsxCli !== undefined)
    expected.push(['tsxCli', layout.tsxCli, 'file']);
  if (layout.bundledResourcesDir !== undefined)
    expected.push([
      'bundledResourcesDir',
      layout.bundledResourcesDir,
      'directory',
    ]);
  if (layout.providerBinaries)
    expected.push(
      ['providerBinaries.claude', layout.providerBinaries.claude, 'file'],
      ['providerBinaries.codex', layout.providerBinaries.codex, 'file'],
    );
  const kinds = await Promise.all(expected.map(([, target]) => kindOf(target)));
  return expected
    .filter(([, , kind], index) => kinds[index] !== kind)
    .map(([member]) => member);
}

export function assertPipelineRunnerNotInit(pid: number = process.pid): void {
  if (pid === 1)
    throw new Error(
      'The pipeline runner must run under an init process such as tini, not as PID 1.',
    );
}

export function killPipelineStepGroup(group: number): void {
  try {
    process.kill(-group, 'SIGKILL');
  } catch {}
}

export interface PipelineRunnerOptions {
  readonly layout: PipelineRunnerLayout;
  readonly launchHost: () => PipelineHostProcess;
  readonly stopHosts?: () => Promise<void>;
  readonly owner?: PipelineOwnerChannel;
  readonly secrets: ExecutionSecretSource;
  readonly targetId: string;
  readonly remoteOwner?: PipelineRemoteOwner;
  readonly codexMcpLauncher?: PipelineHostLauncherCommand;
  readonly memory?: PipelineHostMemoryBudget;
  readonly killProcessGroup?: (processGroupId: number) => void;
  readonly mcpProxy?: PipelineRunnerMcpProxy;
  readonly onHostLost?: (report: {
    readonly code: number;
    readonly lost: number;
  }) => void;
}

export function createPipelineRunner(
  options: PipelineRunnerOptions,
): PipelineHostModule {
  assertPipelineRunnerNotInit();
  const dataRoot = path.resolve(options.layout.dataRoot);
  const pipelineData = new PipelineRunnerDataStore(dataRoot);
  const handoffs = new PipelineRunnerHandoffStore(dataRoot, {
    ...(options.layout.providerStores && {
      providers: options.layout.providerStores,
    }),
    ...(options.layout.runTempRoot !== undefined && {
      runTempRoot: options.layout.runTempRoot,
    }),
  });
  const transcripts = new PipelineRunnerTranscriptStore(dataRoot);
  const capabilities = new PipelineRunnerCapabilityStore(
    dataRoot,
    options.mcpProxy,
  );
  return createPipelineHostModule({
    supervisor: {
      launch: options.launchHost,
      configure: {
        dataRoot,
        ...(options.codexMcpLauncher && {
          codexMcpLauncher: options.codexMcpLauncher,
        }),
        ...(options.memory && { memory: options.memory }),
      },
      resolveLaunch: (): Promise<PipelineHostLaunch> =>
        Promise.reject(pipelinePortableLaunchRefusedError()),
      resolvePortableLaunch: createPipelineRunnerLaunchResolver(
        options.layout,
        pipelineData,
        handoffs,
        capabilities,
      ),
      killProcessGroup: options.killProcessGroup ?? killPipelineStepGroup,
      ...(options.onHostLost && { onHostLost: options.onHostLost }),
      ...(options.remoteOwner && { remoteOwner: options.remoteOwner }),
    },
    ...(options.owner && { owner: options.owner }),
    secrets: options.secrets,
    targetId: options.targetId,
    journal: new PipelineEventJournal(PIPELINE_RUNNER_EVENT_JOURNAL),
    ...(options.stopHosts && { stopHosts: options.stopHosts }),
    runnerOperations: { pipelineData, handoffs, transcripts, capabilities },
  });
}
