import { existsSync } from 'node:fs';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, posix, win32 } from 'node:path';
import { isSea } from 'node:sea';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import {
  ClaudeWorkerLaunchRefusedError,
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
import type { DaemonSelfCustody } from './agent-self-custody';
import {
  claudeLoginProblemOf,
  claudeCustodyAdvice,
  type DaemonClaudeLoginProblem,
} from './agent-self-custody-claude';
import type { DaemonCanopyToolServer } from './canopy-tool-server';

/*
 * Core-daemon composition of the Claude worker runner (CAN-9909 B4 Batch 1).
 *
 * Keeps zero runtime imports from `@canopy/desktop-shared` or
 * `@canopy/execution-engine` so `daemon-desktop-shared-closure.test.ts` stays
 * clean. Resolves `cwd` exclusively from daemon-owned `resolveScope` /
 * `dataRoot`, allocates `runtimeDir` exclusively through
 * `createClaudeWorkerRuntimeFiles`, registers B1 routes on `canopyToolServer`,
 * checks B2 tool approvals through `claudeWorkerApprovals`, checks models
 * through `ownerPolicy`, keeps plugins off (`createRefusingClaudeWorkerPluginPort`),
 * and spawns via exact-environment managed terminals.
 */

/** Per-run working folders for unscoped workers, outside `claude-workers/`. */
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
  WORKER_AGENT_GRANTS.execute,
] as const;

export const DAEMON_CLAUDE_WORKER_RUNNER_OPERATIONS = Object.freeze([
  ...Object.keys(CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS),
  ...Object.keys(CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS),
  ...Object.keys(WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS),
  ...Object.keys(WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS),
]);

export interface DaemonClaudeWorkerRunnerOverrides {
  readonly terminals?: ClaudeWorkerRunnerTerminalPort;
  readonly binaries?: ClaudeLaunchBinaries;
  /** Per-launch binary resolver (the packaged resolver, B4 S-a). */
  readonly resolveBinaries?: (
    signal: AbortSignal,
  ) => Promise<ClaudeLaunchBinaries>;
  /** Tests only: identity of a launch directory (defaults to realpath+stat). */
  readonly identifyDirectory?: (cwd: string) => Promise<string>;
  readonly policy?: Partial<ClaudeWorkerRunnerPolicyPort>;
  readonly modelPolicy?: ClaudeWorkerModelPolicyPort;
  readonly workspaceTrust?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<void | (() => Promise<void>)>;
  readonly claudeConfigDir?: string;
  readonly allowedTranscriptRoots?: readonly string[];
  /** Tests only: override compiled storage rows for claude_worker_runtime. */
  readonly runtimeRows?: readonly StorageOwnershipRow[];
  readonly defaultTimeoutMs?: number;
  readonly defaultStartupTimeoutMs?: number;
  readonly maxQueuedRuns?: number;
  readonly maxWaitersPerRun?: number;
  readonly transcriptReadTimeoutMs?: number;
  /** Tests only: transcript ports in place of the owned-child addon's. */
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
  readonly resolveScope: FilesystemScopeResolver;
  readonly toolServer: Pick<
    DaemonCanopyToolServer,
    'ensureStarted' | 'stop' | 'claudeWorkers'
  >;
  /** Whether the daemon's eager service list owns stopping `toolServer`. */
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
  /**
   * `daemon` custody (CAN-10760): its live login check replaces the policy's
   * `isSignedIn`. Absent is `desktop` custody, which keeps the policy's own.
   */
  readonly selfCustody?: Pick<DaemonSelfCustody, 'login'>;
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
  /**
   * Native file-system ports for the pinned, handle-anchored transcript
   * reader (#14856). See the composition note where the runner is created.
   */
  readonly transcriptFs?: ClaudeWorkerRunnerOptions['transcriptFs'];
}

function toLaunchPlatform(os: PlatformOperatingSystem): ClaudeLaunchPlatform {
  return os === 'win32' || os === 'linux' ? os : 'darwin';
}

function findExecutableOnPath(
  name: string,
  os: PlatformOperatingSystem,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const pathValue = os === 'win32' ? (env.Path ?? env.PATH) : env.PATH;
  if (!pathValue) return undefined;
  const pathSep = os === 'win32' ? ';' : delimiter;
  for (const rawDir of pathValue.split(pathSep)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = os === 'win32' ? win32.join(dir, name) : join(dir, name);
    if (
      (os === 'win32' ? win32.isAbsolute(candidate) : isAbsolute(candidate)) &&
      existsSync(candidate)
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Whether this daemon's own executable is a plain Node runtime that can run
 * the generated hook scripts. A packaged daemon is a single-executable app
 * (its `process.execPath` parses daemon arguments, not a script path) and an
 * Electron-hosted one needs `ELECTRON_RUN_AS_NODE`; neither may be used.
 */
export function daemonExecPathIsPlainNode(
  probe: {
    readonly isSea?: () => boolean;
    readonly versions?: NodeJS.ProcessVersions;
  } = {},
): boolean {
  const sea = probe.isSea ?? isSea;
  const versions = probe.versions ?? process.versions;
  try {
    if (sea()) return false;
  } catch {
    return false;
  }
  return versions.electron === undefined;
}

function refuseBinary(what: string): never {
  throw new ClaudeWorkerLaunchRefusedError(
    'invalid_option_value',
    `The Claude worker ${what} is unavailable for this daemon.`,
  );
}

/**
 * Development/PATH resolution for `claude`, `rg`, `rtk`, and the hook Node.
 * Fails closed in a packaged (SEA) or Electron-hosted daemon: the bundled
 * binaries and the private Node interpreter come from the packaged resolver
 * (B4 S-a), never from `PATH` or the daemon's own executable. Every binary
 * must resolve; an empty path is never handed to the launch builder.
 */
export function resolveDevelopmentClaudeWorkerBinaries(
  dataRoot: string,
  os: PlatformOperatingSystem,
  brand: ClaudeWorkerLaunchPorts['brand'],
  env: Readonly<Record<string, string | undefined>>,
  execPathIsPlainNode: boolean = daemonExecPathIsPlainNode(),
): ClaudeLaunchBinaries {
  if (!execPathIsPlainNode) {
    refuseBinary('packaged launch runtime (bundled binaries and private Node)');
  }
  const rtkDir = join(dataRoot, 'rtk');
  const ext = os === 'win32' ? '.exe' : '';
  const fromBrandEnv = (suffix: string): string | undefined => {
    for (const key of brand.envCandidates(suffix)) {
      const val = env[key];
      if (val && val.length > 0) return val;
    }
    return undefined;
  };
  const required = (suffix: string, name: string, label: string): string =>
    fromBrandEnv(suffix) ??
    findExecutableOnPath(`${name}${ext}`, os, env) ??
    refuseBinary(label);
  return {
    claudeBinaryPath: required('CLAUDE_BINARY_PATH', 'claude', 'Claude binary'),
    ripgrepBinaryPath: required('RIPGREP_BINARY_PATH', 'rg', 'ripgrep binary'),
    rtkBinaryPath: required('RTK_BINARY_PATH', 'rtk', 'RTK binary'),
    nodeExecutablePath: process.execPath,
    rtkManagedEnv: {
      RTK_TELEMETRY_DISABLED: '1',
      RTK_DB_PATH: join(rtkDir, 'rtk.db'),
      RTK_TEE_DIR: join(rtkDir, 'tee'),
    },
    ...(os === 'win32' &&
      env.CLAUDE_CODE_GIT_BASH_PATH && {
        gitBashPath: env.CLAUDE_CODE_GIT_BASH_PATH,
      }),
  };
}

/** Canonical path plus file identity of a launch directory (see `identify`). */
export async function claudeWorkerDirectoryIdentity(
  cwd: string,
): Promise<string> {
  // The canonical path is part of the identity: re-pointing a link on the
  // way to `cwd`, or replacing the directory at the same path, changes it.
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

/**
 * Canonical default model pinned when a caller omits `model`. Checking and
 * pinning this explicit model ensures no unchecked CLI default ever bypasses
 * `ownerPolicy.isBlocked`.
 */
export const DEFAULT_CLAUDE_WORKER_MODEL = 'claude-sonnet-4-6';

function createOwnerModelPolicyAdapter(
  ownerPolicy: OwnerHelperPorts['policy'],
): ClaudeWorkerModelPolicyPort {
  return {
    async resolveModel(request): Promise<{
      readonly allowed: boolean;
      readonly model?: string;
    }> {
      const effectiveModel = request.model ?? DEFAULT_CLAUDE_WORKER_MODEL;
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

/**
 * The runner's policy in `daemon` custody: whether the worker's workspace may
 * use Claude's own login, and the login itself, are read live when a worker is
 * requested or retried and again when its launch starts; the route and the
 * login file once more before the spawn. The policy's cached answer is never
 * asked.
 */
function withLiveLogin(
  options: Pick<DaemonClaudeWorkerRunnerOptions, 'policy' | 'claudeConfigDir'>,
  login: DaemonSelfCustody['login'],
): Partial<ClaudeWorkerRunnerPolicyPort> {
  const passes = async (check: Promise<void>): Promise<boolean> => {
    // The custody has reported why, in fixed text.
    try {
      await check;
      return true;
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
    isSignedIn: (signal, work) =>
      // The check reads the default Claude folder, not an overridden one.
      options.claudeConfigDir === undefined
        ? passes(login.requireWorker(work ?? {}, signal))
        : Promise.reject(
            new ClaudeWorkerSignInRefusedError('sign_in_unsupported'),
          ),
    isStillSignedIn: (signal, work) =>
      passes(login.recheckWorker(work ?? {}, signal)),
  };
}

/**
 * The runner's policy: a live login check where the daemon has one, and
 * workers off while the service holds the login, whatever that check allows.
 */
export function claudeWorkerPolicy(
  options: Pick<
    DaemonClaudeWorkerRunnerOptions,
    'agentCustody' | 'selfCustody' | 'policy' | 'claudeConfigDir'
  >,
): Partial<ClaudeWorkerRunnerPolicyPort> {
  const policy = options.selfCustody
    ? withLiveLogin(options, options.selfCustody.login)
    : (options.policy ?? {});
  // Admission, dequeue and retries all consult this before sign-in.
  return options.agentCustody === 'daemon'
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

  // One Claude config folder for sign-in admission, launch
  // (`CLAUDE_CONFIG_DIR`), and transcript roots: an explicit override, else
  // the daemon's own `CLAUDE_CONFIG_DIR` / `HOME` (`USERPROFILE` on win32).
  // An invalid profile path refuses every launch; it never stops the daemon.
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
          Promise.resolve(
            resolveDevelopmentClaudeWorkerBinaries(
              options.dataRoot,
              options.os,
              brand,
              options.environment(),
            ),
          ));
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
    // Placeholder only when a per-launch resolver supplies the real binaries.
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
      options.modelPolicy ?? createOwnerModelPolicyAdapter(options.ownerPolicy),
    // Batch 1 keeps plugins explicitly off until B3b delivers the plugin port.
    plugins: createRefusingClaudeWorkerPluginPort(warn),
    now: () => Date.now(),
    warn,
  };

  // `stop()` is idempotent and joins a pending lazy bind, so the runner's
  // shutdown always fences a listener that is still starting.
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
      // An unscoped worker never runs in the data root, whose runtime
      // folders hold other workers' MCP bearer configs and hook scripts.
      // Staging resolves the owner-only scratch base; each run then gets its
      // own fresh folder under it (`scratch.create`) as cwd and approval root.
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
      // A child root that lives inside the workspace folder (Cowork notes,
      // prompts) must resolve inside it too: a link there must not make an
      // outside folder the worker's cwd and approval root.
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
      // The same config folder launch and sign-in use: `.claude.json` lives
      // in `CLAUDE_CONFIG_DIR` when one is resolved, else in the home folder.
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
    // CAN-9909: daemon.ts passes the owned-child addon's native ports
    // (claude-worker-transcript-fs.ts): Darwin `openAt`/`statAt`, Linux statx
    // with STATX_BTIME (`statxMask`), Windows `openWin32Dir`. Without them
    // (no addon beside the daemon) the reader fails closed, so a helper
    // settles with no transcriptJsonl and no transcript usage. Never
    // substitute a path-based reader here.
    ...(options.transcriptFs !== undefined && {
      transcriptFs: options.transcriptFs,
    }),
  });

  return {
    coreModule: runner.coreModule,
    workerModule: runner.workerModule,
    async close(): Promise<void> {
      await runner.close();
      await stopLazyToolServer();
    },
  };
}
