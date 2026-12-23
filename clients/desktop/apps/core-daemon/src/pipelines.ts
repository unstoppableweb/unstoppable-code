import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  filesystemSnapshotFailure,
  isFilesystemSnapshotUnavailable,
  readFilesystemScope,
  type CanopyObligationRegistry,
  type FilesystemScopeCatalog,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { refusingExecutionSecretSource } from '@canopy/core-runtime/node/execution-secrets';
import {
  pipelineLaunchRefusedError,
  pipelineServiceLoginRefusedError,
} from '@canopy/core-runtime/node/pipeline';
import {
  PIPELINE_HOST_CONTROL_DEFINITIONS,
  PIPELINE_HOST_DEFINITIONS,
  createPipelineHostModule,
  prepareNativePipelineSurvival,
  type GatewayPipelineOwnerPorts,
  type ManagedPipelineOwnerPorts,
  type PipelineHostLaunch,
  type PipelineHostModuleOptions,
  type PipelineHostProcess,
  type PipelineRemoteOwner,
} from '@canopy/core-runtime/node/pipeline/host';
import type {
  ExecutionHostBudget,
  OwnedExecutionHostPort,
} from '@canopy/core-platform/execution-host';
import { DAEMON_PIPELINE_HOST_ENTRY } from '@canopy/core-platform/execution-host/daemon-payload';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  CanopyAgentCustodyMode,
  CanopyHostExecution,
  CanopyWorkspaceScope,
  WorkerPipelineExecutionStartParams,
  WorkerPipelineHostLaunch,
} from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { resolveDaemonDiscoveryBinaries } from './home-environment-discovery';
import {
  admitPipelinePath,
  pipelineWorktreeRoot,
  realOrRefuse,
  verifiedPipelineRoot,
} from './pipeline-launch-roots';
import {
  accountExecutionHost,
  type DaemonExecutionAccounting,
} from './execution';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
  WorkerPipelineAdvisorRunParamsSchema,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_PIPELINE_ADVISOR_DEFINITIONS,
  createDaemonPipelineAdvisor,
  type DaemonPipelineAdvisor,
} from './pipeline-advisor';

/** Run discovery's empty prompt only for a fresh native profile. Never load
 * project settings, hooks, plugins or MCP servers just to initialize Claude.
 * A launch that fails, times out or leaves no profile is a normal `false`
 * (the survival check then revalidates); only the caller's abort escapes. */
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
      // The timeout bounds the wait even when the SDK ignores the abort.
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

/** The pipeline host's limits (D18). */
export const DAEMON_PIPELINE_HOST_BUDGET: ExecutionHostBudget = {
  heapMb: 1024,
  rssMb: 2048,
};

/** Every `worker.pipeline.*` operation the daemon serves (CAN-5086, CAN-9910 S3). */
export const DAEMON_PIPELINE_DEFINITIONS = {
  ...PIPELINE_HOST_DEFINITIONS,
  instructions: {
    ...PIPELINE_HOST_DEFINITIONS.instructions,
    ...PIPELINE_HOST_CONTROL_DEFINITIONS,
  },
};

export interface DaemonPipelineOptions {
  /** Launches budgeted execution hosts: the daemon relaunched in entry mode. */
  readonly hosts: OwnedExecutionHostPort;
  /** Stops what the hosts ran on, after they stopped. */
  readonly shutdown?: () => Promise<void>;
  /** Resolves the selected scope and its trusted owner on every request. */
  readonly resolveScope: FilesystemScopeResolver;
  /** Whose login model steps run on; only `desktop` runs them (CAN-10760). */
  readonly agentCustody: CanopyAgentCustodyMode;
  /** The daemon's canonical data root. */
  readonly dataRoot: string;
  /**
   * The secure data root the daemon's vault key owner uses (CAN-10781). The
   * pipeline host's Codex sandbox denies the key folder under exactly it.
   */
  readonly secureDataRoot: string;
  /** The daemon's brand, for its Claude binary override prefix (CAN-9912). */
  readonly brandId?: string;
  /** The daemon's own command; the pipeline host's Codex MCP launcher (CAN-5095 D18). */
  readonly codexMcpLauncher: {
    readonly command: string;
    readonly args: readonly string[];
  };
  /**
   * The pipeline host holds a `pipeline` lease while it runs (D23); each
   * running execution keeps the computer awake through it (CAN-5872).
   */
  readonly accounting?: DaemonExecutionAccounting;
  /** Bound once the control plane serves; each running execution holds it (D15). */
  readonly obligations: { current?: Pick<CanopyObligationRegistry, 'hold'> };
  /**
   * The owner channel the daemon shares with its definitions (CAN-7522);
   * the pipeline host makes its own without one.
   */
  readonly owner?: PipelineOwnerChannel;
  /** Observes each pipeline host that ended under its executions. */
  readonly onHostLost?: (report: {
    readonly code: number;
    readonly lost: number;
  }) => void;
  /**
   * The owner is remote, such as the web core over the relay: its delegation
   * lease sets the owner timers and an owner-loss pause records `owner_lost`
   * (CAN-6102). The daemon's own composition never sets it.
   */
  readonly remoteOwner?: PipelineRemoteOwner;
  /**
   * The daemon's Cloud account services where account authority is selected
   * (CAN-6997): governed-native and AI Credits launches are then admitted
   * from them. Absent, those runs keep pausing at quit.
   */
  readonly managed?: ManagedPipelineOwnerPorts;
  /**
   * The daemon's AI gateway ports (CAN-10602), composed whether or not a
   * Cloud account is: AI gateway launches are admitted only from them, and
   * refuse while custody isn't served. Absent, those runs pause at quit.
   */
  readonly gateway?: GatewayPipelineOwnerPorts;
  /**
   * The helper host Workflow Advisor turns run on, read at each turn
   * (CAN-9910 run-advisor). Its routes keep proxy, gateway and AI Credits
   * models unavailable (CAN-9909 QR-4). Absent, the advisor is not served.
   */
  readonly helpers?: () =>
    | { readonly service: StructuredHelperService }
    | undefined;
  /** The daemon's typed preferences the advisor reads its model from. */
  readonly preferences?: () => Promise<PreferencesData | undefined>;
}

/**
 * Verifies a start's host-local launch against the roots this daemon serves
 * (D17) and resolves it for the pipeline host.
 */
async function resolveLaunch(
  options: DaemonPipelineOptions,
  params: WorkerPipelineExecutionStartParams,
  execution: CanopyHostExecution & { pipelineLaunch: WorkerPipelineHostLaunch },
): Promise<PipelineHostLaunch> {
  const { workspaceId, worktreeId } = params;
  const launch = execution.pipelineLaunch;
  // Model steps get none of a chat turn's limits on the service's own login.
  // The host runs no model step, its children's included, without these
  // binaries, and Resume and Retry reuse a launch this let through.
  if (
    launch.providerBinaries !== undefined &&
    options.agentCustody !== 'desktop'
  )
    throw pipelineServiceLoginRefusedError();
  const dataRoot = await verifiedPipelineRoot(options.dataRoot);
  // A worktree run is admitted in its worktree, a directory run only in its
  // cowork folder, a global run in the data root (CAN-9910 P1-G1).
  let worktree = dataRoot;
  if (params.runScope === 'global') {
    // A global run has no checkout, and works in its own global workspace,
    // which the executor puts in place of its cwd.
    if (
      launch.repoPath !== undefined ||
      (await admitPipelinePath(launch.cwd, [dataRoot])) !== dataRoot
    )
      throw pipelineLaunchRefusedError();
  } else {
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
    let catalog: FilesystemScopeCatalog;
    try {
      catalog = await readFilesystemScope(
        scope,
        await options.resolveScope(scope, 'roots'),
        'roots',
      );
    } catch (error) {
      // A catalog the system refused to read is not a refused launch.
      if (isFilesystemSnapshotUnavailable(error))
        throw filesystemSnapshotFailure(error);
      throw pipelineLaunchRefusedError();
    }
    const cowork = catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID);
    if (params.runScope === 'worktree')
      worktree = await pipelineWorktreeRoot(catalog);
    else if (cowork?.kind === 'standalone')
      worktree = await verifiedPipelineRoot(cowork.absolutePath);
    else throw pipelineLaunchRefusedError();
  }
  if (launch.globalWorkspaceDir !== undefined)
    throw pipelineLaunchRefusedError();
  const inWorktree = (value: string): Promise<string> =>
    admitPipelinePath(value, [worktree]);
  const inRoots = (value: string): Promise<string> =>
    admitPipelinePath(value, [worktree, dataRoot]);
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
  // The provider CLIs a run's model steps start (CAN-5095 D21), checked as `nodeProcess` is.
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
  // The app's bundled resources a run's plugin steps read (CAN-5832), checked as `bundledActionsDir` is.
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
  const pipelineFileDir = await optional(launch.pipelineFileDir, inRoots);
  const pipelineDataDir = await optional(launch.pipelineDataDir, inRoots);
  const assetsDir = await optional(launch.assetsDir, inRoots);
  const executionCheckoutRoot =
    launch.executionCheckoutRoot === null ||
    launch.executionCheckoutRoot === undefined
      ? launch.executionCheckoutRoot
      : await inRoots(launch.executionCheckoutRoot);
  const { secrets: _secrets, ...rest } = params;
  void _secrets;
  return {
    // A global run's workspace and worktree are unverified context: the
    // executor never sees them (CAN-9910 P1-G1).
    params:
      params.runScope === 'global'
        ? { ...rest, workspaceId: null, worktreeId: null }
        : rest,
    launch: {
      ...launch,
      cwd: await inWorktree(launch.cwd),
      bundledActionsDir,
      ...(repoPath !== undefined && { repoPath }),
      ...(pipelineFileDir !== undefined && { pipelineFileDir }),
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

/**
 * `worker.pipeline.*` over a supervised pipeline host (CAN-5086, CAN-9910 S3):
 * start, get (with its detail, CAN-6117), list, cancel, events, resume, retry,
 * matrixJob.retry and matrixVariant.cancel for host-local launches from
 * leased clients. Only the owner can sweep or checkpoint. The owner also
 * settles host steps over `worker.pipeline.hostRequests` (CAN-5771). Phase 5 checkpoints
 * every running execution, then stops the host; running executions hold the
 * daemon up until then (D15). The composition is the one the cloud runner
 * shares (CAN-6173).
 */
export function createDaemonPipelineModule(
  options: DaemonPipelineOptions,
): RuntimeModule {
  const supervisor: PipelineHostModuleOptions['supervisor'] = {
    launch: (): PipelineHostProcess =>
      accountExecutionHost(
        options.accounting,
        options.hosts.launch({
          entry: DAEMON_PIPELINE_HOST_ENTRY,
          serviceName: 'Pipeline host',
          budget: DAEMON_PIPELINE_HOST_BUDGET,
        }),
        {
          family: 'pipeline',
          label: 'Pipeline host',
          groupId: 'pipelines',
          // Counted as a process: 'pipeline-execution' is a rollup of
          // registered steps, which the daemon does not register.
          kind: 'other',
        },
      ),
    configure: {
      dataRoot: options.dataRoot,
      secureDataRoot: options.secureDataRoot,
      codexMcpLauncher: options.codexMcpLauncher,
      platform: hostOperatingSystem(),
    },
    resolveLaunch: (params, execution): Promise<PipelineHostLaunch> =>
      resolveLaunch(options, params, execution),
    // Selected in code only for positively closed native launches. All other
    // owner-bound runs retain the existing app_shutdown checkpoint path.
    prepareOwnerRun: (identity, start, signal) => {
      // The pause explains the account or gateway blocker, not a setup failure.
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
      return prepareNativePipelineSurvival(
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
      ).catch(() => {
        start.launch.nativeSetupFailure ??= 'daemon-validation';
        return undefined;
      });
    },
    holdExecution: (executionId): (() => void) => {
      const releaseHold =
        options.obligations.current?.hold('pipeline execution') ??
        ((): void => undefined);
      // The run keeps the computer awake while keep awake is on, after the
      // app quits too (CAN-5872).
      const releaseAwake =
        options.accounting?.keepAwake('pipeline', executionId) ??
        ((): void => undefined);
      return (): void => {
        releaseAwake();
        releaseHold();
      };
    },
    killProcessGroup: (group): void => {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // Already gone, or not ours to signal.
      }
    },
    ...(options.onHostLost && { onHostLost: options.onHostLost }),
    ...(options.remoteOwner && { remoteOwner: options.remoteOwner }),
  };
  // Workflow Advisor's on-demand turn (CAN-9910 run-advisor S1).
  const helpers = options.helpers;
  const advisor: DaemonPipelineAdvisor | undefined = helpers
    ? createDaemonPipelineAdvisor({
        dataRoot: options.dataRoot,
        helpers,
        preferences:
          options.preferences ??
          ((): Promise<undefined> => Promise.resolve(undefined)),
      })
    : undefined;
  const module = createPipelineHostModule({
    supervisor,
    ...(options.owner && { owner: options.owner }),
    secrets: refusingExecutionSecretSource,
    serveControls: true,
    stopHosts: async (): Promise<void> => {
      await advisor?.close();
      await options.hosts.shutdown();
      await options.shutdown?.();
    },
  }).module;
  // Revision 2 of the start admits launch gateway observations (CAN-10602).
  const served: RuntimeModule = {
    ...module,
    schemaRevisions: {
      ...module.schemaRevisions,
      ...WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
    },
  };
  return advisor ? withPipelineAdvisor(served, advisor) : served;
}

/** Adds `worker.pipeline.advisor.run` to the daemon's pipelines module. */
function withPipelineAdvisor(
  module: RuntimeModule,
  advisor: DaemonPipelineAdvisor,
): RuntimeModule {
  return {
    ...module,
    definitions: {
      ...module.definitions,
      instructions: {
        ...module.definitions.instructions,
        ...DAEMON_PIPELINE_ADVISOR_DEFINITIONS,
      },
    },
    handlers: {
      ...module.handlers,
      instructions: {
        ...module.handlers.instructions,
        'worker.pipeline.advisor.run': (
          params: unknown,
        ): ReturnType<DaemonPipelineAdvisor['run']> =>
          advisor.run(WorkerPipelineAdvisorRunParamsSchema.parse(params)),
      },
    },
  };
}
