import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import {
  canopyCapabilityUnavailableError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import {
  createRefusingClaudeWorkerPluginPort,
  type ClaudeLaunchBinaries,
  type ClaudeLaunchPlatform,
  type ClaudeWorkerLaunchPorts,
  type ClaudeWorkerModelPolicyPort,
} from '@canopy/core-runtime/node/agent/claude-worker-launch';
import {
  ClaudeWorkerSignInRefusedError,
  createClaudeWorkerRunner,
  ensureClaudeWorkspaceTrust,
  removeClaudeWorkspaceTrust,
  resolveClaudeWorkerConfigDir,
  type ClaudeWorkerRunner,
  type ClaudeWorkerRunnerOptions,
  type ClaudeWorkerRunnerPolicyPort,
  type ClaudeWorkerRunnerRoutePort,
  type ClaudeWorkerNetworkEnvironment,
  type ClaudeWorkerRunnerTerminalPort,
} from '@canopy/core-runtime/node/agent/claude-worker-runner';
import { createClaudeWorkerRuntimeFiles } from '@canopy/core-runtime/node/agent/claude-worker-runtime-files';
import type {
  ClaudeWorkerToolApprovalPort,
  OwnerHelperPorts,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_CLAUDE_WORKER_GRANTS,
  CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS,
  WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  WORKER_AGENT_GRANTS,
  type CanopyAgentCustodyMode,
  type CoreAgentClaudeWorkerScope,
} from '@canopy/protocol/canopy-core';
import { isNativeClaudeModel } from './agent-host-worker';
import { resolveClaudeWorkerLaunchBinaries } from './claude-worker-launch-env';
import type { DaemonSelfCustody } from './agent-self-custody';
import {
  claudeLoginProblemOf,
  claudeCustodyAdvice,
} from './agent-self-custody-claude';
import type { DaemonClaudeLoginProblem } from './agent-self-custody-refusal';
import type { DaemonCanopyToolServer } from './canopy-tool-server';

export const CLAUDE_WORKER_SCRATCH_DIR = 'claude-worker-scratch';
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isInsidePath(
  platform: ClaudeLaunchPlatform,
  root: string,
  candidate: string,
): boolean {
  const paths = platform === 'win32' ? win32 : posix;
  const rel = paths.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !paths.isAbsolute(rel));
}

export const DAEMON_CLAUDE_WORKER_RUNNER_OWNER_GRANTS = [
  CORE_AGENT_CLAUDE_WORKER_GRANTS.host,
  CORE_AGENT_CLAUDE_WORKER_GRANTS.read,
  WORKER_AGENT_GRANTS.execute,
] as const;

export const DAEMON_CLAUDE_WORKER_READ_CALLER_GRANTS = [
  CORE_AGENT_CLAUDE_WORKER_GRANTS.read,
] as const;

export const DAEMON_CLAUDE_WORKER_RUNNER_OPERATIONS = Object.freeze([
  ...Object.keys(CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS),
  ...Object.keys(CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS),
  ...Object.keys(WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS),
  ...Object.keys(WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS),
]);

const APP_START_REFUSED =
  'This app does not start workers on a background service that uses its own login.';

export function refuseAppWorkerStarts(
  runner: ClaudeWorkerRunner,
): Pick<ClaudeWorkerRunner, 'coreModule' | 'workerModule'> {
  const refuse = (message?: string) => (): Promise<never> =>
    Promise.reject(canopyCapabilityUnavailableError(message));
  const { coreModule, workerModule } = runner;
  return {
    coreModule: {
      ...coreModule,
      handlers: {
        ...coreModule.handlers,
        instructions: {
          ...coreModule.handlers.instructions,
          'core.agent.claudeWorker.stage': refuse(APP_START_REFUSED),
          'core.agent.claudeWorker.retry': refuse(APP_START_REFUSED),
        },
      },
    },
    workerModule: {
      ...workerModule,
      handlers: {
        ...workerModule.handlers,
        instructions: {
          ...workerModule.handlers.instructions,
          'worker.agent.claudeWorker.run': refuse(),
        },
      },
    },
  };
}

export interface DaemonClaudeWorkerRunnerOverrides {
  readonly terminals?: ClaudeWorkerRunnerTerminalPort;
  readonly binaries?: ClaudeLaunchBinaries;
  readonly resolveBinaries?: (
    signal: AbortSignal,
  ) => Promise<ClaudeLaunchBinaries>;
  readonly identifyDirectory?: (cwd: string) => Promise<string>;
  readonly policy?: Partial<ClaudeWorkerRunnerPolicyPort>;
  readonly modelPolicy?: ClaudeWorkerModelPolicyPort;
  readonly workspaceTrust?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<void | (() => Promise<void>)>;
  readonly claudeConfigDir?: string;
  readonly allowedTranscriptRoots?: readonly string[];
  readonly runtimeRows?: readonly StorageOwnershipRow[];
  readonly defaultTimeoutMs?: number;
  readonly defaultStartupTimeoutMs?: number;
  readonly maxQueuedRuns?: number;
  readonly maxWaitersPerRun?: number;
  readonly transcriptReadTimeoutMs?: number;
  readonly transcriptFs?: ClaudeWorkerRunnerOptions['transcriptFs'];
}

export interface DaemonClaudeWorkerRunnerOptions {
  readonly agentCustody: CanopyAgentCustodyMode;
  readonly os: PlatformOperatingSystem;
  readonly dataRoot: string;
  readonly brandId: string;
  readonly brandDisplayName?: string;
  readonly toolsNamespace?: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly networkEnvironment?: ClaudeWorkerNetworkEnvironment;
  readonly resolveScope: FilesystemScopeResolver;
  readonly toolServer: Pick<
    DaemonCanopyToolServer,
    'ensureStarted' | 'stop' | 'claudeWorkers'
  >;
  readonly stopToolServerOnClose: boolean;
  readonly approvals: ClaudeWorkerToolApprovalPort;
  readonly ownerPolicy: OwnerHelperPorts['policy'];
  readonly terminals: ClaudeWorkerRunnerTerminalPort;
  readonly binaries?: ClaudeLaunchBinaries;
  readonly resolveBinaries?: (
    signal: AbortSignal,
  ) => Promise<ClaudeLaunchBinaries>;
  readonly identifyDirectory?: (cwd: string) => Promise<string>;
  readonly policy?: Partial<ClaudeWorkerRunnerPolicyPort>;
  readonly selfCustody?: Pick<DaemonSelfCustody, 'login' | 'claudeWorkers'>;
  readonly modelPolicy?: ClaudeWorkerModelPolicyPort;
  readonly workspaceTrust?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<void | (() => Promise<void>)>;
  readonly claudeConfigDir?: string;
  readonly allowedTranscriptRoots?: readonly string[];
  readonly runtimeRows?: readonly StorageOwnershipRow[];
  readonly defaultTimeoutMs?: number;
  readonly defaultStartupTimeoutMs?: number;
  readonly maxQueuedRuns?: number;
  readonly maxWaitersPerRun?: number;
  readonly transcriptReadTimeoutMs?: number;
  readonly transcriptFs?: ClaudeWorkerRunnerOptions['transcriptFs'];
}

function toLaunchPlatform(os: PlatformOperatingSystem): ClaudeLaunchPlatform {
  return os === 'win32' || os === 'linux' ? os : 'darwin';
}

export async function claudeWorkerDirectoryIdentity(
  cwd: string,
): Promise<string> {
  const canonical = await realpath(cwd);
  const st = await stat(canonical, { bigint: true });
  if (!st.isDirectory()) {
    throw new Error('The Claude worker directory is not a directory.');
  }
  return `${canonical}\u0000${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

function createDaemonBrand(options: {
  readonly brandId: string;
  readonly brandDisplayName?: string;
  readonly toolsNamespace?: string;
}): ClaudeWorkerLaunchPorts['brand'] {
  const internalName = options.brandId;
  const upperPrefix = internalName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const displayName =
    options.brandDisplayName ??
    (internalName.length > 0
      ? `${internalName.slice(0, 1).toUpperCase()}${internalName.slice(1)}`
      : internalName);
  const toolsNamespace =
    options.toolsNamespace ?? internalName.replace(/-/g, '_');
  return {
    internalName,
    displayName,
    toolsNamespace,
    integrationTokenEnvVar: `${upperPrefix}_INTEGRATION_TOKEN`,
    envName: (suffix: string): string => `${upperPrefix}_${suffix}`,
    envCandidates: (suffix: string): readonly string[] => [
      `${upperPrefix}_${suffix}`,
    ],
  };
}

export const DEFAULT_CLAUDE_WORKER_MODEL = 'claude-sonnet-4-6';

function createOwnerModelPolicyAdapter(
  ownerPolicy: OwnerHelperPorts['policy'],
  agentCustody: CanopyAgentCustodyMode,
): ClaudeWorkerModelPolicyPort {
  return {
    async resolveModel(request): Promise<{
      readonly allowed: boolean;
      readonly model?: string;
    }> {
      const effectiveModel = request.model ?? DEFAULT_CLAUDE_WORKER_MODEL;
      if (agentCustody === 'daemon' && !isNativeClaudeModel(effectiveModel))
        return { allowed: false };
      const blocked = await ownerPolicy.isBlocked(
        {
          model: effectiveModel,
          workspaceId: request.projectId,
        },
        request.signal,
      );
      return blocked
        ? { allowed: false }
        : { allowed: true, model: effectiveModel };
    },
  };
}

const REFUSED_FOR = {
  signed_out: 'sign_in_required',
  unsupported: 'sign_in_unsupported',
  unchecked: 'sign_in_unchecked',
} as const satisfies Record<
  DaemonClaudeLoginProblem,
  ClaudeWorkerSignInRefusedError['reason']
>;

function withLiveLogin(
  options: Pick<DaemonClaudeWorkerRunnerOptions, 'policy' | 'claudeConfigDir'>,
  login: DaemonSelfCustody['login'],
): Partial<ClaudeWorkerRunnerPolicyPort> {
  const passes = async <T>(check: Promise<T>): Promise<T> => {
    try {
      return await check;
    } catch (error) {
      throw new ClaudeWorkerSignInRefusedError(
        REFUSED_FOR[claudeLoginProblemOf(error) ?? 'unchecked'],
        claudeCustodyAdvice(error),
      );
    }
  };
  return {
    ...options.policy,
    requiresStagedWork: true,
    ownerAtStage: (projectId, signal) => login.ownerAtStage(projectId, signal),
    async recheckOwnerAfterSpawn(work, signal) {
      await passes(login.recheckOwnerAfterSpawn(work, signal));
    },
    async isSignedIn(signal, work) {
      if (options.claudeConfigDir !== undefined)
        throw new ClaudeWorkerSignInRefusedError('sign_in_unsupported');
      await passes(login.requireWorker(work ?? {}, signal));
      return true;
    },
    guardRun: (work, ended, stop) =>
      passes(login.guardWorkerRun(work, ended, stop)),
  };
}

export function claudeWorkerPolicy(
  options: Pick<
    DaemonClaudeWorkerRunnerOptions,
    'agentCustody' | 'selfCustody' | 'policy' | 'claudeConfigDir'
  >,
): Partial<ClaudeWorkerRunnerPolicyPort> {
  const policy = options.selfCustody
    ? withLiveLogin(options, options.selfCustody.login)
    : (options.policy ?? {});
  return options.agentCustody === 'daemon' &&
    options.selfCustody?.claudeWorkers === undefined
    ? {
        ...policy,
        isEnabled: (): Promise<boolean> => Promise.resolve(false),
      }
    : policy;
}

export function createDaemonClaudeWorkerRunner(
  options: DaemonClaudeWorkerRunnerOptions,
): ClaudeWorkerRunner {
  const platform = toLaunchPlatform(options.os);
  const runtimeFiles = createClaudeWorkerRuntimeFiles({
    dataRoot: options.dataRoot,
    platform,
    ...(options.runtimeRows && { rows: options.runtimeRows }),
  });

  const routes: ClaudeWorkerRunnerRoutePort = {
    ensureStarted: (): Promise<void> => options.toolServer.ensureStarted(),
    register: (session) => options.toolServer.claudeWorkers.register(session),
    has: (sessionKey) => options.toolServer.claudeWorkers.has(sessionKey),
  };

  const brand = createDaemonBrand({
    brandId: options.brandId,
    ...(options.brandDisplayName !== undefined && {
      brandDisplayName: options.brandDisplayName,
    }),
    ...(options.toolsNamespace !== undefined && {
      toolsNamespace: options.toolsNamespace,
    }),
  });

  const warn = (message: string): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', component: 'claude-worker-runner', message })}\n`,
    );
  };

  let configDir: ReturnType<typeof resolveClaudeWorkerConfigDir> = {};
  let configDirError: unknown;
  try {
    configDir = resolveClaudeWorkerConfigDir({
      platform,
      ...(options.claudeConfigDir !== undefined && {
        explicitConfigDir: options.claudeConfigDir,
      }),
      daemonEnv: options.environment(),
    });
  } catch (error) {
    configDirError = error;
  }
  const baseResolveBinaries =
    options.resolveBinaries ??
    (options.binaries
      ? undefined
      : (): Promise<ClaudeLaunchBinaries> =>
          resolveClaudeWorkerLaunchBinaries({
            os: options.os,
            dataRoot: options.dataRoot,
            brand,
            environment: options.environment(),
          }));
  const resolveBinaries =
    configDirError === undefined
      ? baseResolveBinaries
      : (): Promise<ClaudeLaunchBinaries> =>
          Promise.reject(
            configDirError instanceof Error
              ? configDirError
              : new Error('The Claude profile folder is invalid.'),
          );

  const launchPorts: ClaudeWorkerLaunchPorts = {
    brand,
    binaries: options.binaries ?? {
      claudeBinaryPath: '',
      ripgrepBinaryPath: '',
      rtkBinaryPath: '',
      nodeExecutablePath: '',
      rtkManagedEnv: {},
    },
    ...(configDir.claudeConfigDir !== undefined && {
      claudeConfigDir: configDir.claudeConfigDir,
    }),
    modelPolicy:
      options.modelPolicy ??
      createOwnerModelPolicyAdapter(options.ownerPolicy, options.agentCustody),
    plugins: createRefusingClaudeWorkerPluginPort(warn),
    now: () => Date.now(),
    warn,
  };

  const stopLazyToolServer = async (): Promise<void> => {
    if (options.stopToolServerOnClose) {
      await options.toolServer.stop();
    }
  };

  const scratchFolder = (runId: string): string => {
    if (!RUN_ID.test(runId)) {
      throw new Error('Invalid Claude worker run id.');
    }
    return join(options.dataRoot, CLAUDE_WORKER_SCRATCH_DIR, runId);
  };

  const resolveCwd = async (
    scope: CoreAgentClaudeWorkerScope,
  ): Promise<string> => {
    const hasProject = scope.projectId !== undefined;
    const hasWorktree = scope.worktreeId !== undefined;
    const hasRoot = scope.rootId !== undefined;
    if (!hasProject && !hasWorktree && !hasRoot) {
      const scratch = join(options.dataRoot, CLAUDE_WORKER_SCRATCH_DIR);
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      return scratch;
    }
    if (!hasProject || !hasWorktree) {
      throw new Error('Checkout scope requires both projectId and worktreeId.');
    }
    const fsScope = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    };
    const catalog = await readFilesystemScope(
      fsScope,
      await options.resolveScope(fsScope, 'roots'),
      'roots',
    );
    if (scope.rootId !== undefined) {
      const target = catalog.byId.get(scope.rootId);
      if (!target || target.kind === 'attachments') {
        throw new Error('Requested scope root is unavailable.');
      }
      const workspace = [...catalog.byId.values()].find(
        (root) => root.kind !== 'attachments',
      );
      if (
        workspace !== undefined &&
        workspace !== target &&
        isInsidePath(platform, workspace.absolutePath, target.absolutePath)
      ) {
        const [workspaceReal, targetReal] = await Promise.all([
          realpath(workspace.absolutePath),
          realpath(target.absolutePath),
        ]);
        if (!isInsidePath(platform, workspaceReal, targetReal)) {
          throw new Error('Requested scope root leaves its workspace.');
        }
      }
      return target.absolutePath;
    }
    for (const root of catalog.byId.values()) {
      if (root.kind !== 'attachments') {
        return root.absolutePath;
      }
    }
    throw new Error('No checkout root available for scope.');
  };

  const workspaceTrust =
    options.workspaceTrust ??
    (async (
      cwd: string,
      signal?: AbortSignal,
    ): Promise<() => Promise<void>> => {
      if (configDirError !== undefined) {
        throw configDirError instanceof Error
          ? configDirError
          : new Error('The Claude worker config folder is invalid.');
      }
      const env = options.environment();
      const homeDir =
        configDir.homeDirOverride ??
        (platform === 'win32'
          ? (env.USERPROFILE ?? env.HOME)
          : (env.HOME ?? env.USERPROFILE));
      const target = {
        platform,
        ...(configDir.claudeConfigDir !== undefined && {
          claudeConfigDir: configDir.claudeConfigDir,
        }),
        ...(homeDir !== undefined && { homeDir }),
      };
      const { addedPaths } = await ensureClaudeWorkspaceTrust(cwd, {
        ...target,
        ...(signal !== undefined && { signal }),
      });
      return async (): Promise<void> => {
        await removeClaudeWorkspaceTrust(addedPaths, target);
      };
    });

  const runner = createClaudeWorkerRunner({
    platform,
    hostEnv: options.environment,
    ...(options.networkEnvironment && {
      networkEnvironment: options.networkEnvironment,
    }),
    launchPorts,
    runtimeFiles,
    routes,
    approvals: options.approvals,
    terminals: options.terminals,
    workspaceTrust,
    scope: {
      resolveCwd,
      scratch: {
        async create(runId: string): Promise<string> {
          const dir = scratchFolder(runId);
          await mkdir(join(options.dataRoot, CLAUDE_WORKER_SCRATCH_DIR), {
            recursive: true,
            mode: 0o700,
          });
          await mkdir(dir, { mode: 0o700 });
          return realpath(dir);
        },
        async remove(runId: string): Promise<void> {
          await rm(scratchFolder(runId), { recursive: true, force: true });
        },
      },
      identify: options.identifyDirectory ?? claudeWorkerDirectoryIdentity,
    },
    ...(resolveBinaries && { resolveLaunchBinaries: resolveBinaries }),
    trustedForwarderPrincipalId: 'core',
    ...(options.stopToolServerOnClose && {
      onAfterShutdown: stopLazyToolServer,
    }),
    policy: claudeWorkerPolicy(options),
    ...((options.allowedTranscriptRoots ||
      configDir.transcriptProjectsRoot !== undefined) && {
      allowedTranscriptRoots: [
        ...(configDir.transcriptProjectsRoot !== undefined
          ? [configDir.transcriptProjectsRoot]
          : []),
        ...(options.allowedTranscriptRoots ?? []),
      ],
    }),
    ...(options.defaultTimeoutMs !== undefined && {
      defaultTimeoutMs: options.defaultTimeoutMs,
    }),
    ...(options.defaultStartupTimeoutMs !== undefined && {
      defaultStartupTimeoutMs: options.defaultStartupTimeoutMs,
    }),
    ...(options.maxQueuedRuns !== undefined && {
      maxQueuedRuns: options.maxQueuedRuns,
    }),
    ...(options.maxWaitersPerRun !== undefined && {
      maxWaitersPerRun: options.maxWaitersPerRun,
    }),
    ...(options.transcriptReadTimeoutMs !== undefined && {
      transcriptReadTimeoutMs: options.transcriptReadTimeoutMs,
    }),
    ...(options.transcriptFs !== undefined && {
      transcriptFs: options.transcriptFs,
    }),
  });

  return {
    coreModule: runner.coreModule,
    workerModule: runner.workerModule,
    hasLiveWorker: (chat) => runner.hasLiveWorker(chat),
    cancelChatWorkers: (chat) => runner.cancelChatWorkers(chat),
    async close(): Promise<void> {
      await runner.close();
      await stopLazyToolServer();
    },
  };
}
