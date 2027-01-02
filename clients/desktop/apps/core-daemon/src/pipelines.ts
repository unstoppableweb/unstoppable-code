import { randomUUID } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  isInsidePipelineRoot,
  pipelineCoworkRunRoot,
  pipelineProjectOwnerAccess,
  pipelineProjectRunRoot,
  readFilesystemScope,
  type CanopyObligationRegistry,
  type FilesystemScopeResolver,
  type PipelineProjectOwners,
} from '@canopy/core-runtime/node';
import { refusingExecutionSecretSource } from '@canopy/core-runtime/node/execution-secrets';
import {
  pipelineAgentStepsRefusal,
  pipelineLaunchRefusedError,
  pipelineServiceLoginRefusedError,
  pipelineWithoutAppRefusal,
} from '@canopy/core-runtime/node/pipeline';
import {
  PIPELINE_HOST_CONTROL_DEFINITIONS,
  PIPELINE_HOST_DEFINITIONS,
  createPipelineHostModule,
  prepareHostStepSurvival,
  prepareNativePipelineSurvival,
  type GatewayPipelineOwnerPorts,
  type ManagedPipelineOwnerPorts,
  type PipelineChildWorktree,
  type PipelineControlPaths,
  type PipelineHostLaunch,
  type PipelineHostHandlers,
  type PipelineHostModuleOptions,
  type PipelineHostProcess,
  type PipelineNoAppOwner,
  type PipelineAgentSettingsAnswer,
  type PipelineRemoteOwner,
  type PipelineRunHostStepNeeds,
  type PipelineRunHostSteps,
} from '@canopy/core-runtime/node/pipeline/host';
import type {
  ExecutionHostBudget,
  OwnedExecutionHostPort,
} from '@canopy/core-platform/execution-host';
import { DAEMON_PIPELINE_HOST_ENTRY } from '@canopy/core-platform/execution-host/daemon-payload';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_SWEEP_MAX,
  type CanopyAgentCustodyMode,
  type CanopyCallerDescriptor,
  type CanopyHostExecution,
  type CanopyWorkspaceScope,
  type WorkerPipelineChildWorkflowPlace,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineExecutionStatus,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostLaunchEvent,
  type WorkerPipelineWithoutAppRefusalDetails,
} from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { isMissingPathError } from '@canopy/core-runtime/node/path-safety';
import { WORKFLOW_RUN_HOLD } from './lifetime-health';
import type { BindDaemonGroupSteps } from './pipeline-group-steps';
import {
  preparePipelineLedger,
  type PipelineLedgerPorts,
} from './pipeline-ledger';
import type { BindDaemonReviewPublisher } from './pipeline-review-publisher';
import { resolveDaemonDiscoveryBinaries } from './home-environment-discovery';
import { requireChildWorkflowOwner } from './pipeline-child-admission';
import {
  hasStoredPipelineExecution,
  listStoredPipelineExecutions,
  loadExecutionState,
} from './pipeline-execution-reads';
import { requireModelProviderOwner } from './pipeline-model-providers-admission';
import { createDaemonNoAppRunRecords } from './pipeline-no-app-records';
import {
  admitPipelinePackage,
  type ConfirmLivePipelinePackage,
} from './pipeline-package-admission';
import { requireCodexPluginOwner } from './pipeline-codex-plugins-admission';
import { requireRuntimeModelOwner } from './pipeline-runtime-models-admission';
import {
  admitPipelinePath,
  admitRunPath,
  bringsEventFile,
  managedCoworkHome,
  pipelineWorktreeRoot,
  realOrMissing,
  realOrRefuse,
  trustedRoots,
  verifiedPipelineRoot,
  type PipelineRunRoot,
} from './pipeline-launch-roots';
import {
  accountExecutionHost,
  type DaemonExecutionAccounting,
} from './execution';
import { createDaemonExecutionHostHealth } from './execution-host-health';
import {
  withPipelineCancelNotice,
  withPipelineRunEnd,
  type PipelineCancelNotice,
} from './pipeline-run-end-owner';
import {
  DEFAULT_MAX_ACTIVE_PIPELINE_EXECUTIONS,
  type PreferencesData,
} from '@canopy/protocol/preferences';
import {
  WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
  WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
} from '@canopy/protocol/canopy-core';
export async function bootstrapClaudePipelineProfile(
  home: string,
  configDir: string | undefined,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv = process.env,
  brandId?: string,
): Promise<boolean> {
  try {
    return await launchClaudeProfileBootstrap(
      home,
      configDir,
      signal,
      environment,
      brandId,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    return false;
  }
}

async function launchClaudeProfileBootstrap(
  home: string,
  configDir: string | undefined,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
  brandId: string | undefined,
): Promise<boolean> {
  const profile = join(configDir ?? home, '.claude.json');
  try {
    await lstat(profile);
    return false;
  } catch (error) {
    if (
      typeof error !== 'object' ||
      !error ||
      !('code' in error) ||
      error.code !== 'ENOENT'
    )
      throw error;
  }
  const os = hostOperatingSystem();
  if (!os || os === 'win32') return false;
  const binaries = await resolveDaemonDiscoveryBinaries({
    os,
    arch: process.arch,
    environment,
    ...(brandId !== undefined && { brandId }),
  });
  const { startClaudeDiscoveryQuery } =
    await import('./home-environment-claude-discovery-worker');
  signal.throwIfAborted();
  const abortController = new AbortController();
  const abort = (): void => abortController.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 10_000);
  try {
    const query = startClaudeDiscoveryQuery({
      ...binaries,
      cwd: home,
      abortController,
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: configDir,
        PATH: environment.PATH,
        TMPDIR: environment.TMPDIR,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      settingSources: [],
      strictEmptyMcpConfig: true,
      plugins: [],
      localMemoryEnabled: true,
      admissionSettings: { disableAllHooks: true, autoMemoryEnabled: false },
      onStderr: () => {},
    });
    try {
      const ready = Promise.all([
        query.supportedCommands(),
        query.mcpServerStatus(),
      ]);
      const stopped = new Promise<never>((_, reject) => {
        abortController.signal.addEventListener(
          'abort',
          () => reject(new Error('Claude profile bootstrap stopped.')),
          { once: true },
        );
      });
      ready.catch(() => {});
      stopped.catch(() => {});
      await Promise.race([ready, stopped]);
      abortController.signal.throwIfAborted();
      return (await lstat(profile)).isFile();
    } finally {
      void query.interrupt().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    abort();
  }
}

export const DAEMON_PIPELINE_HOST_BUDGET: ExecutionHostBudget = {
  heapMb: 1024,
  rssMb: 2048,
};

export const DAEMON_PIPELINE_DEFINITIONS = {
  ...PIPELINE_HOST_DEFINITIONS,
  instructions: {
    ...PIPELINE_HOST_DEFINITIONS.instructions,
    ...PIPELINE_HOST_CONTROL_DEFINITIONS,
  },
};

export interface DaemonPipelineOptions {
  readonly hosts: OwnedExecutionHostPort;
  readonly hostsDirectory?: string;
  readonly shutdown?: () => Promise<void>;
  readonly resolveScope: FilesystemScopeResolver;
  readonly ledger?: Omit<
    PipelineLedgerPorts,
    'resolveScope' | 'dataRoot' | 'owners' | 'reviews'
  >;
  readonly projectOwners?: PipelineProjectOwners;
  readonly agentCustody: CanopyAgentCustodyMode;
  readonly dataRoot: string;
  readonly secureDataRoot: string;
  readonly brandId?: string;
  readonly codexMcpLauncher: {
    readonly command: string;
    readonly args: readonly string[];
  };
  readonly accounting?: DaemonExecutionAccounting;
  readonly obligations: { current?: Pick<CanopyObligationRegistry, 'hold'> };
  readonly owner?: PipelineOwnerChannel;
  readonly noAppOwner?: PipelineNoAppOwner;
  readonly beginCancel?: PipelineCancelNotice;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly onHostLost?: (report: {
    readonly code: number;
    readonly lost: number;
  }) => void;
  readonly remoteOwner?: PipelineRemoteOwner;
  readonly managed?: ManagedPipelineOwnerPorts;
  readonly gateway?: GatewayPipelineOwnerPorts;
  readonly agentSettings?: PipelineAgentSettingsAnswer;
  readonly confirmLivePackage?: ConfirmLivePipelinePackage;
  readonly preferences?: () => Promise<PreferencesData | undefined>;
  readonly publishReviews?: BindDaemonReviewPublisher;
  readonly moveToGroups?: BindDaemonGroupSteps;
}

async function bindRunHostSteps(
  { publishReviews, moveToGroups }: DaemonPipelineOptions,
  accountId: string | undefined,
  { reviews, groups }: PipelineRunHostStepNeeds,
): Promise<PipelineRunHostSteps | undefined> {
  const bound: PipelineRunHostSteps[] = [];
  if (reviews) {
    const steps =
      accountId === undefined ? undefined : await publishReviews?.(accountId);
    if (!steps) return undefined;
    bound.push(steps);
  }
  if (groups) {
    const steps = await moveToGroups?.();
    if (!steps) return undefined;
    bound.push(steps);
  }
  return {
    beforeApp: async (request, signal) => {
      for (const steps of bound) await steps.beforeApp?.(request, signal);
    },
    answer: async (request, delivery, signal) => {
      for (const steps of bound) {
        const result = await steps.answer(request, delivery, signal);
        if (result) return result;
      }
      return undefined;
    },
  };
}

const SAME_OWNER_ONLY: PipelineProjectOwners = {
  organizationProjectsAvailable: () => true,
  isLinked: () => Promise.resolve(false),
};

async function pipelineRunRoot(
  options: DaemonPipelineOptions,
  params: Pick<
    WorkerPipelineExecutionStartParams,
    'runScope' | 'workspaceId' | 'worktreeId' | 'owner'
  >,
  dataRoot: string,
  named: readonly string[],
  personalOnly = false,
  ownerOnly = false,
): Promise<PipelineRunRoot> {
  const { workspaceId, worktreeId } = params;
  if (params.runScope === 'global') return { root: dataRoot };
  if (!workspaceId || (params.runScope === 'worktree' && !worktreeId))
    throw pipelineLaunchRefusedError();
  const context = parseWorkspaceContext(params.owner);
  const scope: CanopyWorkspaceScope = {
    workspaceId,
    ...(worktreeId && { worktreeId }),
    ...(context?.kind === 'organization' && {
      organizationId: context.organizationId,
    }),
  };
  if (personalOnly && context?.kind !== 'personal')
    throw pipelineLaunchRefusedError();
  if (params.runScope === 'directory' && !worktreeId) {
    const project = await trustedRoots(() =>
      pipelineProjectRunRoot({
        workspaceId,
        owner: params.owner,
        paths: named,
        dataRoot,
        resolveScope: options.resolveScope,
        owners: options.projectOwners ?? SAME_OWNER_ONLY,
      }),
    );
    if (project.kind !== 'cowork') {
      if (project.kind === 'refused' || personalOnly)
        throw pipelineLaunchRefusedError();
      const { root, folder } = project;
      if ((await admitPipelinePath(root, [root])) !== root)
        throw pipelineLaunchRefusedError();
      return { root, folder };
    }
  }
  const catalog = await trustedRoots(async () => {
    const dependencies = await options.resolveScope(scope, 'roots');
    if (personalOnly && dependencies.organizationId !== undefined)
      throw pipelineLaunchRefusedError();
    if (
      ownerOnly &&
      (context === null ||
        (context.kind === 'personal' &&
          dependencies.organizationId !== undefined))
    )
      throw pipelineLaunchRefusedError();
    return readFilesystemScope(scope, dependencies, 'roots');
  });
  if (params.runScope === 'worktree')
    return { root: await pipelineWorktreeRoot(catalog) };
  const cowork = catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID);
  if (
    cowork?.kind !== 'standalone' ||
    (personalOnly &&
      (!worktreeId ||
        cowork.absolutePath !== managedCoworkHome(dataRoot, workspaceId)))
  )
    throw pipelineLaunchRefusedError();
  const recorded = cowork.absolutePath;
  const place = personalOnly
    ? null
    : await trustedRoots(() => pipelineCoworkRunRoot(recorded, dataRoot));
  if (!place?.extended) return { root: await verifiedPipelineRoot(recorded) };
  if ((await admitPipelinePath(place.root, [place.root])) !== place.root)
    throw pipelineLaunchRefusedError();
  return { root: place.root, folder: place.folder };
}

async function resolveControlPaths(
  options: DaemonPipelineOptions,
  { params, launch, projectFolder }: PipelineHostLaunch,
  { cwd, repoPath }: PipelineControlPaths,
): Promise<PipelineControlPaths> {
  if (!projectFolder && cwd === undefined && repoPath === undefined) return {};
  if (params.runScope === 'global' && repoPath !== undefined)
    throw pipelineLaunchRefusedError();
  const dataRoot = await verifiedPipelineRoot(options.dataRoot);
  const kept = projectFolder
    ? [launch.cwd, ...(repoPath === undefined ? [launch.repoPath] : [])].filter(
        (value) => value !== undefined,
      )
    : [];
  const run = await pipelineRunRoot(options, params, dataRoot, [
    ...kept,
    ...[cwd, repoPath].filter((value) => value !== undefined),
  ]);
  if (
    run.folder !== undefined &&
    run.folder !== run.root &&
    run.root !== projectFolder
  )
    throw pipelineLaunchRefusedError();
  for (const value of kept)
    if ((await admitRunPath(value, run)) !== value)
      throw pipelineLaunchRefusedError();
  if (
    projectFolder &&
    launch.planPath !== undefined &&
    !isInsidePipelineRoot(run.root, launch.planPath)
  )
    throw pipelineLaunchRefusedError();
  return {
    ...(cwd !== undefined && { cwd: await admitRunPath(cwd, run) }),
    ...(repoPath !== undefined && {
      repoPath: await admitRunPath(repoPath, run),
    }),
  };
}

async function childWorktreeRoot(
  options: DaemonPipelineOptions,
  { workspaceId, worktreeId }: PipelineChildWorktree,
  runOwner: WorkerPipelineExecutionStartParams['owner'],
  dataRoot: string,
): Promise<PipelineRunRoot> {
  const access = await trustedRoots(async () => {
    const { organizationId } = await options.resolveScope(
      { workspaceId },
      'roots',
    );
    return pipelineProjectOwnerAccess(
      workspaceId,
      runOwner,
      organizationId,
      options.projectOwners ?? SAME_OWNER_ONLY,
    );
  });
  if (access === null) throw pipelineLaunchRefusedError();
  return pipelineRunRoot(
    options,
    {
      runScope: 'worktree',
      workspaceId,
      worktreeId,
      owner: access === 'other' ? 'personal' : runOwner,
    },
    dataRoot,
    [],
  );
}

async function pipelineSourceRoot(
  options: DaemonPipelineOptions,
  params: Pick<
    WorkerPipelineExecutionStartParams,
    'runScope' | 'workspaceId' | 'owner'
  >,
  source: NonNullable<WorkerPipelineHostLaunch['pipelineSource']>,
): Promise<PipelineRunRoot> {
  if (params.runScope !== 'worktree' || params.workspaceId === null)
    throw pipelineLaunchRefusedError();
  const run = await childWorktreeRoot(
    options,
    { workspaceId: params.workspaceId, worktreeId: source.worktreeId },
    params.owner,
    await verifiedPipelineRoot(options.dataRoot),
  );
  if (source.cwd !== run.root) throw pipelineLaunchRefusedError();
  return run;
}

async function admitChildDefinition(
  options: DaemonPipelineOptions,
  { params, launch: { pipelineSource } }: PipelineHostLaunch,
  file: string,
): Promise<void> {
  if (
    !pipelineSource ||
    !isInsidePipelineRoot(pipelineSource.cwd, resolve(file))
  )
    return;
  await admitRunPath(
    file,
    await pipelineSourceRoot(options, params, pipelineSource),
  );
}

async function admitChildPlace(
  options: DaemonPipelineOptions,
  run: PipelineHostLaunch,
  parent: PipelineChildWorktree | null,
  place: WorkerPipelineChildWorkflowPlace,
): Promise<PipelineChildWorktree | null> {
  const { params } = run;
  const { scope, workspaceId, worktreeId, cwd, repoPath } = place;
  const sameRun =
    (workspaceId === null || workspaceId === params.workspaceId) &&
    (worktreeId === null || worktreeId === params.worktreeId);
  let worktree = parent;
  if (scope === 'worktree') {
    if (workspaceId === null || worktreeId === null)
      throw pipelineLaunchRefusedError();
    worktree =
      sameRun && params.runScope === 'worktree'
        ? null
        : { workspaceId, worktreeId };
  } else if (!sameRun) throw pipelineLaunchRefusedError();
  const named = [cwd, ...(repoPath === undefined ? [] : [repoPath])];
  if (worktree === null && params.runScope !== 'global') {
    await resolveControlPaths(options, run, {
      cwd,
      ...(repoPath !== undefined && { repoPath }),
    });
    return null;
  }
  const dataRoot = await verifiedPipelineRoot(options.dataRoot);
  if (worktree === null && scope !== 'global')
    throw pipelineLaunchRefusedError();
  const root =
    worktree === null
      ? { root: dataRoot }
      : await childWorktreeRoot(options, worktree, params.owner, dataRoot);
  for (const value of named) await admitRunPath(value, root);
  return worktree;
}

function planFileEvent(
  event: WorkerPipelineHostLaunchEvent | undefined,
): Exclude<WorkerPipelineHostLaunchEvent, { name: 'dispatch' }> | undefined {
  if (event === undefined || event.name === 'dispatch') return undefined;
  return event.planCopy !== undefined || event.planName !== undefined
    ? undefined
    : event;
}

async function isPlanFile(
  file: string,
  mayBeMissing: boolean,
): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if (mayBeMissing && isMissingPathError(error)) return true;
    throw error;
  }
}

async function resolveLaunch(
  options: DaemonPipelineOptions,
  params: WorkerPipelineExecutionStartParams,
  execution: CanopyHostExecution & { pipelineLaunch: WorkerPipelineHostLaunch },
  personalOnly = false,
): Promise<PipelineHostLaunch> {
  const launch = execution.pipelineLaunch;
  const claimRevision = execution.pipelineControl?.claimRevision;
  requireModelProviderOwner(launch, personalOnly);
  if (
    launch.providerBinaries !== undefined &&
    options.agentCustody !== 'desktop'
  )
    throw pipelineServiceLoginRefusedError();
  requireCodexPluginOwner(launch, personalOnly);
  requireChildWorkflowOwner(launch, personalOnly);
  requireRuntimeModelOwner(launch, personalOnly);
  if (personalOnly && bringsEventFile(launch))
    throw pipelineLaunchRefusedError();
  const dataRoot = await verifiedPipelineRoot(options.dataRoot);
  if (
    params.runScope === 'global' &&
    (launch.repoPath !== undefined ||
      (await admitPipelinePath(launch.cwd, [dataRoot])) !== dataRoot)
  )
    throw pipelineLaunchRefusedError();
  if (
    personalOnly &&
    params.runScope === 'directory' &&
    launch.repoPath !== undefined
  )
    throw pipelineLaunchRefusedError();
  const run = await pipelineRunRoot(
    options,
    params,
    dataRoot,
    launch.repoPath === undefined
      ? [launch.cwd]
      : [launch.cwd, launch.repoPath],
    personalOnly,
    claimRevision !== undefined,
  );
  if (launch.globalWorkspaceDir !== undefined)
    throw pipelineLaunchRefusedError();
  const inWorktree = (value: string): Promise<string> =>
    admitRunPath(value, run);
  const byRealPath = (value: string): Promise<string> =>
    admitPipelinePath(value, [run.root]);
  const inRoots = (value: string): Promise<string> =>
    admitRunPath(value, run, [dataRoot]);
  const optional = async (
    value: string | undefined,
    check: (value: string) => Promise<string>,
  ): Promise<string | undefined> =>
    value === undefined ? undefined : check(value);
  const bundledActionsDir = await realOrRefuse(launch.bundledActionsDir);
  if (!(await stat(bundledActionsDir)).isDirectory())
    throw pipelineLaunchRefusedError();
  let nodeProcess = launch.nodeProcess;
  if (nodeProcess) {
    const command = await realOrRefuse(nodeProcess.command);
    if (!(await stat(command)).isFile()) throw pipelineLaunchRefusedError();
    nodeProcess = { ...nodeProcess, command };
  }
  let providerBinaries = launch.providerBinaries;
  if (providerBinaries) {
    const [claude, codex] = await Promise.all(
      [providerBinaries.claude, providerBinaries.codex].map(async (binary) => {
        const real = await realOrRefuse(binary);
        if (!(await stat(real)).isFile()) throw pipelineLaunchRefusedError();
        return real;
      }),
    );
    providerBinaries = { claude, codex };
  }
  let bundledResourcesDir = launch.bundledResourcesDir;
  if (bundledResourcesDir !== undefined) {
    bundledResourcesDir = await realOrRefuse(bundledResourcesDir);
    if (!(await stat(bundledResourcesDir)).isDirectory())
      throw pipelineLaunchRefusedError();
  }
  const assetPaths: Record<string, string> = {};
  for (const [name, value] of Object.entries(launch.assetPaths ?? {}))
    assetPaths[name] = await inRoots(value);
  const repoPath = await optional(launch.repoPath, inWorktree);
  const planEvent = planFileEvent(launch.event);
  const mayBeMissing = planEvent?.planText === undefined;
  const planPath = await optional(launch.planPath, (value) =>
    mayBeMissing
      ? admitPipelinePath(value, [run.root], undefined, realOrMissing)
      : byRealPath(value),
  );
  if (
    planPath !== undefined &&
    (params.runScope === 'global' ||
      personalOnly ||
      planEvent === undefined ||
      !(await isPlanFile(planPath, mayBeMissing)))
  )
    throw pipelineLaunchRefusedError();
  let { pipelineSource } = launch;
  let inDefinitions = inRoots;
  if (pipelineSource) {
    const source = await pipelineSourceRoot(options, params, pipelineSource);
    inDefinitions = (value): Promise<string> => admitRunPath(value, source);
    pipelineSource = {
      ...pipelineSource,
      filePath: await inDefinitions(pipelineSource.filePath),
    };
  }
  const pipelineFileDir = await optional(launch.pipelineFileDir, inDefinitions);
  const pipelineDataDir = await optional(launch.pipelineDataDir, inRoots);
  const assetsDir = await optional(launch.assetsDir, inRoots);
  const executionCheckoutRoot =
    launch.executionCheckoutRoot === null ||
    launch.executionCheckoutRoot === undefined
      ? launch.executionCheckoutRoot
      : await inRoots(launch.executionCheckoutRoot);
  const packagePath = await admitPipelinePackage({
    dataRoot,
    params,
    launch,
    unattended: personalOnly,
    ...(options.confirmLivePackage && { confirm: options.confirmLivePackage }),
  });
  const { secrets: _secrets, ...rest } = params;
  void _secrets;
  return {
    ...(packagePath !== undefined && { packagePath }),
    ...(planPath !== undefined && { planRoot: run.root }),
    ...(run.folder !== undefined && { projectFolder: run.root }),
    ...(claimRevision !== undefined && {
      claimRevision,
      savedRoots: [run.root, dataRoot],
    }),
    params:
      params.runScope === 'global'
        ? { ...rest, workspaceId: null, worktreeId: null }
        : rest,
    launch: {
      ...launch,
      cwd: await inWorktree(launch.cwd),
      bundledActionsDir,
      ...(repoPath !== undefined && { repoPath }),
      ...(planPath !== undefined && { planPath }),
      ...(pipelineFileDir !== undefined && { pipelineFileDir }),
      ...(pipelineSource && { pipelineSource }),
      ...(pipelineDataDir !== undefined && { pipelineDataDir }),
      ...(assetsDir !== undefined && { assetsDir }),
      ...(launch.assetPaths !== undefined && { assetPaths }),
      ...(executionCheckoutRoot !== undefined && { executionCheckoutRoot }),
      ...(nodeProcess && { nodeProcess }),
      ...(providerBinaries && { providerBinaries }),
      ...(bundledResourcesDir !== undefined && { bundledResourcesDir }),
    },
    processEnvironment: execution.childEnvironment,
  };
}

function endsWhenAppQuits({
  pipelinePackage,
  codexPlugins,
  childWorkflows,
  runtimeModels,
  modelTurns,
}: WorkerPipelineHostLaunch): boolean {
  return (
    pipelinePackage !== undefined ||
    codexPlugins !== undefined ||
    childWorkflows !== undefined ||
    runtimeModels !== undefined ||
    modelTurns !== undefined
  );
}

export function createDaemonPipelineModule(options: DaemonPipelineOptions): {
  readonly module: RuntimeModule;
  readonly unattended: DaemonUnattendedPipelinePort;
  readonly cancelRun: (
    executionId: string,
  ) => Promise<WorkerPipelineExecutionStatus>;
} {
  let hostsLost = 0;
  let running = 0;
  const idleListeners = new Set<() => void>();
  const places = new Map<string, number>();
  const placeListeners = new Set<() => void>();
  const takePlace = (executionId: string): (() => void) => {
    places.set(executionId, (places.get(executionId) ?? 0) + 1);
    let taken = true;
    return (): void => {
      if (!taken) return;
      taken = false;
      const left = (places.get(executionId) ?? 1) - 1;
      if (left > 0) places.set(executionId, left);
      else places.delete(executionId);
    };
  };
  const hostHealth = createDaemonExecutionHostHealth({
    service: 'worker.pipeline.host',
    entry: DAEMON_PIPELINE_HOST_ENTRY,
    work: 'workflows',
    ...(options.hostsDirectory !== undefined && {
      directory: options.hostsDirectory,
    }),
  });
  const unattendedStarts = new Map<string, () => Promise<boolean>>();
  const reservedStarts = new Set<string>();
  const startAccounts = new Map<string, string>();
  const supervisor: PipelineHostModuleOptions['supervisor'] = {
    launch: (): PipelineHostProcess =>
      accountExecutionHost(
        options.accounting,
        hostHealth.observe(
          options.hosts.launch({
            entry: DAEMON_PIPELINE_HOST_ENTRY,
            serviceName: 'Pipeline host',
            budget: DAEMON_PIPELINE_HOST_BUDGET,
          }),
        ),
        {
          family: 'pipeline',
          label: 'Pipeline host',
          groupId: 'pipelines',
          kind: 'other',
        },
      ),
    configure: {
      dataRoot: options.dataRoot,
      secureDataRoot: options.secureDataRoot,
      codexMcpLauncher: options.codexMcpLauncher,
      platform: hostOperatingSystem(),
    },
    ...(options.agentSettings && { agentSettings: options.agentSettings }),
    hasStoredExecution: (id) =>
      hasStoredPipelineExecution(options.dataRoot, id),
    listStoredExecutions: (query) =>
      listStoredPipelineExecutions(options.dataRoot, query),
    resolveLaunch: async (params, execution): Promise<PipelineHostLaunch> => {
      const recheck = unattendedStarts.get(params.executionId);
      const launch = await resolveLaunch(
        options,
        params,
        execution,
        recheck !== undefined,
      );
      if (recheck && !(await recheck().catch(() => false)))
        throw pipelineLaunchRefusedError();
      return launch;
    },
    resolveControlPaths: async (stored, paths) => {
      const { pipelineSource } = stored.launch;
      if (pipelineSource)
        await pipelineSourceRoot(options, stored.params, pipelineSource);
      return resolveControlPaths(options, stored, paths);
    },
    admitChildPlace: (run, parent, place) =>
      admitChildPlace(options, run, parent, place),
    admitChildDefinition: (run, file) =>
      admitChildDefinition(options, run, file),
    prepareOwnerRun: async (identity, start, signal) => {
      if (endsWhenAppQuits(start.launch)) return undefined;
      const { publishReviews } = options;
      const accountId = startAccounts.get(identity.executionId);
      const bindHostSteps = (
        needs: PipelineRunHostStepNeeds,
      ): Promise<PipelineRunHostSteps | undefined> =>
        bindRunHostSteps(options, accountId, needs);
      const hostStepRun = await prepareHostStepSurvival(
        identity,
        start,
        bindHostSteps,
        signal,
      );
      if (hostStepRun) return hostStepRun;
      const onBlockers = (
        blockers: readonly NonNullable<
          WorkerPipelineHostLaunch['nativeRouteBlockers']
        >[number][],
      ): void => {
        start.launch.nativeRouteBlockers = [
          ...new Set([
            ...(start.launch.nativeRouteBlockers ?? []),
            ...blockers,
          ]),
        ];
      };
      const authority = await prepareNativePipelineSurvival(
        identity,
        start,
        options.dataRoot,
        signal,
        hostOperatingSystem(),
        (reason): void => {
          start.launch.nativeSetupFailure = reason;
        },
        options.managed && { ...options.managed, onBlockers },
        (home, configDir, bootstrapSignal) =>
          bootstrapClaudePipelineProfile(
            home,
            configDir,
            bootstrapSignal,
            process.env,
            options.brandId,
          ),
        options.gateway && { ...options.gateway, onBlockers },
        bindHostSteps,
      ).catch(() => {
        start.launch.nativeSetupFailure ??= 'daemon-validation';
        return undefined;
      });
      if (
        !authority ||
        !options.ledger ||
        authority.survivalAssessment?.disposition !== 'continues'
      )
        return authority;
      const ledger = await preparePipelineLedger(
        {
          ...options.ledger,
          resolveScope: options.resolveScope,
          dataRoot: options.dataRoot,
          owners: options.projectOwners ?? SAME_OWNER_ONLY,
          ...(publishReviews &&
            accountId !== undefined && {
              reviews: (): ReturnType<BindDaemonReviewPublisher> =>
                publishReviews(accountId),
            }),
        },
        start,
      );
      return ledger ? { ...authority, ledger } : authority;
    },
    holdExecution: (executionId): (() => void) => {
      const releaseHold =
        options.obligations.current?.hold(WORKFLOW_RUN_HOLD) ??
        ((): void => undefined);
      const releaseAwake =
        options.accounting?.keepAwake('pipeline', executionId) ??
        ((): void => undefined);
      running += 1;
      const leavePlace = takePlace(executionId);
      let held = true;
      return (): void => {
        releaseAwake();
        releaseHold();
        if (!held) return;
        held = false;
        running -= 1;
        leavePlace();
        for (const listener of Array.from(placeListeners)) listener();
        if (running === 0)
          for (const listener of Array.from(idleListeners)) listener();
      };
    },
    ...(options.noAppOwner && {
      noAppOwner: options.noAppOwner,
      noAppRunRecords: createDaemonNoAppRunRecords(
        options.dataRoot,
        options.environment,
      ),
    }),
    killProcessGroup: (group): void => {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {}
    },
    onHostLost: (report): void => {
      hostsLost += 1;
      options.onHostLost?.(report);
    },
    ...(options.remoteOwner && { remoteOwner: options.remoteOwner }),
  };
  const host = createPipelineHostModule({
    supervisor,
    ...(options.owner && { owner: options.owner }),
    secrets: refusingExecutionSecretSource,
    serveControls: true,
    health: hostHealth.health,
    stopHosts: async (): Promise<void> => {
      await options.hosts.shutdown();
      await options.shutdown?.();
    },
  });
  const executionsDir = join(options.dataRoot, 'pipeline-executions');
  const startRun =
    host.handlers.instructions['worker.pipeline.execution.start'];
  const cancelInHost =
    host.handlers.instructions['worker.pipeline.execution.cancel'];
  const cancelOrAskOwner =
    cancelInHost && options.owner
      ? withPipelineRunEnd(cancelInHost, {
          owner: options.owner,
          readOwnerPid: async (executionId) =>
            (await loadExecutionState(executionId, executionsDir))?.owner_pid,
          read: (executionId) => host.supervisor.get(executionId),
        })
      : cancelInHost;
  const cancelRun =
    cancelOrAskOwner && options.beginCancel
      ? withPipelineCancelNotice(cancelOrAskOwner, options.beginCancel)
      : cancelOrAskOwner;
  const served: RuntimeModule = {
    ...host.module,
    handlers: {
      ...host.module.handlers,
      instructions: {
        ...host.module.handlers.instructions,
        ...(startRun && {
          'worker.pipeline.execution.start': withStartAccount(
            startRun,
            startAccounts,
          ),
        }),
        ...(cancelRun && { 'worker.pipeline.execution.cancel': cancelRun }),
      },
    },
    schemaRevisions: {
      ...host.module.schemaRevisions,
      ...WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
      ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
    },
  };
  return {
    module: served,
    cancelRun: async (executionId) => {
      if (!cancelRun) throw new Error('This daemon cancels no workflow run.');
      const requestId = randomUUID();
      const { execution } = await cancelRun(
        { executionId },
        {
          requestId,
          caller: PAIRED_RUN_STOP_CALLER,
          metadata: { idempotencyKey: requestId },
          signal: new AbortController().signal,
        },
      );
      return execution.status;
    },
    unattended: {
      start: async (start, signal, recheck): Promise<void> => {
        const { executionId } = start.params;
        if (!startRun || unattendedStarts.has(executionId))
          throw pipelineLaunchRefusedError();
        unattendedStarts.set(executionId, recheck);
        try {
          await startRun(start.params, {
            requestId: executionId,
            caller: UNATTENDED_PIPELINE_CALLER,
            metadata: { idempotencyKey: executionId },
            signal,
            execution: unattendedExecution(start),
          });
        } finally {
          unattendedStarts.delete(executionId);
        }
      },
      refusal: async (start, signal) => {
        const execution = unattendedExecution(start);
        try {
          await host.supervisor.admitStart(start.params, execution);
          await host.supervisor.checkAgentSteps(
            start.params,
            execution,
            signal,
          );
          return undefined;
        } catch (error) {
          const refused = pipelineWithoutAppRefusal(error);
          if (refused) return { kind: 'without_app', ...refused };
          const message = pipelineAgentStepsRefusal(error);
          return message === undefined
            ? undefined
            : { kind: 'agent_steps', message };
        }
      },
      sweep: async (executionIds): Promise<{ failureCount: number }> => {
        let failureCount = 0;
        for (
          let from = 0;
          from < executionIds.length;
          from += WORKER_PIPELINE_SWEEP_MAX
        )
          failureCount += (
            await host.supervisor.sweep({
              requestId: randomUUID(),
              executionIds: executionIds.slice(
                from,
                from + WORKER_PIPELINE_SWEEP_MAX,
              ),
            })
          ).failureCount;
        return { failureCount };
      },
      hostsLost: (): number => hostsLost,
      busy: (): boolean => running > 0,
      onIdle: (listener): (() => void) => {
        idleListeners.add(listener);
        return (): void => {
          idleListeners.delete(listener);
        };
      },
      reservePlace: async (executionId) => {
        const preferences = await options
          .preferences?.()
          .catch(() => undefined);
        const max = preferences
          ? preferences.maxActivePipelineExecutions
          : DEFAULT_MAX_ACTIVE_PIPELINE_EXECUTIONS;
        return max !== null && !places.has(executionId) && places.size >= max
          ? null
          : takePlace(executionId);
      },
      onPlaceFree: (listener): (() => void) => {
        placeListeners.add(listener);
        return (): void => {
          placeListeners.delete(listener);
        };
      },
      reserveStart: (executionId): (() => void) => {
        reservedStarts.add(executionId);
        return (): void => {
          reservedStarts.delete(executionId);
        };
      },
      startReserved: (executionId): boolean => reservedStarts.has(executionId),
      state: async (executionId) => {
        const stored = await loadExecutionState(executionId, executionsDir);
        return stored
          ? {
              status: stored.status,
              ...(stored.completed_at !== undefined && {
                completedAt: stored.completed_at,
              }),
            }
          : null;
      },
    },
  };
}

type PipelineStartHandler = NonNullable<
  PipelineHostHandlers['instructions']['worker.pipeline.execution.start']
>;

function withStartAccount(
  startRun: PipelineStartHandler,
  accounts: Map<string, string>,
): PipelineStartHandler {
  return async (params, context) => {
    const { executionId } = params;
    const accountId = context.metadata.expectedCloudAccountId;
    if (accountId === undefined || accounts.has(executionId))
      return startRun(params, context);
    accounts.set(executionId, accountId);
    try {
      return await startRun(params, context);
    } finally {
      accounts.delete(executionId);
    }
  };
}

export interface DaemonUnattendedStart {
  readonly params: WorkerPipelineExecutionStartParams;
  readonly pipelineLaunch: WorkerPipelineHostLaunch;
  readonly processEnvironment: Readonly<Record<string, string>>;
}

function unattendedExecution({
  pipelineLaunch,
  processEnvironment,
}: DaemonUnattendedStart): CanopyHostExecution {
  return {
    childEnvironment: { ...processEnvironment },
    pipelineLaunch,
    pipelineOrigin: { desktopPeer: false },
  };
}

export type DaemonUnattendedRefusal =
  | ({ readonly kind: 'without_app' } & WorkerPipelineWithoutAppRefusalDetails)
  | { readonly kind: 'agent_steps'; readonly message: string };

export interface DaemonUnattendedPipelinePort {
  refusal(
    start: DaemonUnattendedStart,
    signal: AbortSignal,
  ): Promise<DaemonUnattendedRefusal | undefined>;
  start(
    start: DaemonUnattendedStart,
    signal: AbortSignal,
    recheck: () => Promise<boolean>,
  ): Promise<void>;
  sweep(
    executionIds: readonly string[],
  ): Promise<{ readonly failureCount: number }>;
  hostsLost(): number;
  busy(): boolean;
  onIdle(listener: () => void): () => void;
  reservePlace(executionId: string): Promise<(() => void) | null>;
  onPlaceFree(listener: () => void): () => void;
  reserveStart(executionId: string): () => void;
  startReserved(executionId: string): boolean;
  state(executionId: string): Promise<{
    readonly status: WorkerPipelineExecutionStatus;
    readonly completedAt?: string;
  } | null>;
}

export type DaemonManualStartPort = Pick<
  DaemonUnattendedPipelinePort,
  'start' | 'state' | 'reservePlace' | 'reserveStart' | 'startReserved'
>;

export function daemonManualStartPort(
  port: DaemonUnattendedPipelinePort,
): DaemonManualStartPort {
  return {
    start: (start, signal, recheck) => port.start(start, signal, recheck),
    state: (executionId) => port.state(executionId),
    reservePlace: (executionId) => port.reservePlace(executionId),
    reserveStart: (executionId) => port.reserveStart(executionId),
    startReserved: (executionId) => port.startReserved(executionId),
  };
}

const UNATTENDED_PIPELINE_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'core-daemon:unattended-schedules',
  authorityId: 'core.daemon.unattended-schedules',
  interfaceKind: 'daemon',
  grants: [WORKER_PIPELINE_GRANTS.write],
};

const PAIRED_RUN_STOP_CALLER: CanopyCallerDescriptor = {
  ...UNATTENDED_PIPELINE_CALLER,
  clientInstanceId: 'core-daemon:paired-run-stop',
  authorityId: 'core.daemon.paired-run-stop',
};
