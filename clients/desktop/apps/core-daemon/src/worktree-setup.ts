import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { UserEnvironmentPort } from '@canopy/core-platform/user-environment';
import {
  CanopyOperationError,
  type CanopyDispatcher,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import {
  HOOK_SHELL_VARIABLES,
  isCoreDaemonHookVariable,
  pickShellVariables,
  type RecordedWorkOwnership,
  type WorkOwnershipReader,
} from '@canopy/core-runtime/node/agent/host-requests';
import { fingerprintW5Parameters } from '@canopy/core-runtime/node/w5/keyed-operation';
import { stripHostChildEnvironment } from '@canopy/core-runtime/user-environment';
import type { DaemonHookShellVariables } from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import {
  setPrefixedEnv,
  type DaemonHookEnvironment,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-runs';
import type {
  OperationServicePort,
  OperationReceiptInput,
} from '@canopy/core-runtime/node/operations';
import type { DaemonScriptDefinitionsHost } from '@canopy/core-runtime/node/script/daemon-script-definitions';
import {
  isSetupRun,
  scriptContextDirectory,
  scriptContextUnavailableError,
  type ScriptExecutionWorker,
  type ScriptProcessOutcome,
  type ScriptProcessResult,
} from '@canopy/core-runtime/node/script/execution';
import {
  readLegacyCiphertext,
  type UserEnvironmentInjectorPort,
  type UserEnvironmentSavedSecretsPort,
  type VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import { noChatSecretSaved } from '@canopy/core-runtime/node/agent/secrets';
import { resolveLegacyPatPaths } from '@canopy/core-runtime/node/secure-data-dir';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  runProjectWorktreeSetup,
  runWorkspaceWorktreeSetup,
  type WorktreeSetupHost,
  type WorktreeSetupObserver,
  type WorktreeSetupRepo,
  type WorktreeSetupRunResult,
  type WorktreeSetupScriptResult,
  type WorktreeSetupScriptRun,
} from '@canopy/core-runtime/node/worktree/setup-sequence';
import {
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeCreateResultSchema,
  type CanopyJsonValue,
  type CoreWorktreeCreateParams,
  type OperationRecord,
  type WorkerScriptContext,
  type WorkerScriptOutputSecrets,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SCRIPT_TIMEOUT_SECONDS,
  normalizeScriptDefinition,
} from '@canopy/protocol/scripts';
import { applyDaemonGuardedChildEnv } from './egress-policy';
import { stripAmbientGitHubTokens } from './execution-hosts';
import {
  internalWorktreeCreateCall,
  WORKTREE_SETUP_CALLER,
} from './internal-worktree-create';

export const DAEMON_WORKTREE_SETUP_KIND = 'core.worktree.setup';
const USER_ENVIRONMENT_WAIT_MS = 10_000;

export const SETUP_NEEDS_TERMINAL_MESSAGE =
  'A setup script takes typed input, which needs the desktop app, so no setup script ran. Open the desktop app and run setup there.';
const SETUP_ALREADY_STARTED_MESSAGE =
  "This worktree's setup was already started, so it was not run again.";
const SETUP_CANCELLED_MESSAGE = 'This worktree setup was cancelled.';

export type DaemonWorktreeSetupScript = Omit<
  WorktreeSetupScriptResult,
  'logRef'
>;

interface StoredSetup {
  readonly status: WorktreeSetupRunResult['status'];
  readonly needsTerminal?: boolean;
  readonly scripts: readonly DaemonWorktreeSetupScript[];
}

export interface DaemonWorktreeSetupOutcome {
  readonly status: StoredSetup['status'] | 'cancelled' | 'interrupted';
  readonly scripts: readonly DaemonWorktreeSetupScript[];
  readonly detail?: string;
}

export interface DaemonWorktreeWithSetup {
  readonly worktreeId: string;
  readonly branchName?: string;
  readonly configured: Promise<boolean>;
  readonly done: Promise<DaemonWorktreeSetupOutcome>;
}

interface WorkflowSetup {
  readonly signal: AbortSignal;
  authorize(signal: AbortSignal, worktreeId?: string): Promise<void>;
  created(worktreeId: string): Promise<void>;
}

export interface DaemonWorktreeSetups {
  recorded(
    workspaceId: string,
    worktreeId: string,
    idempotencyKey: string,
  ): Promise<SetupHandle | undefined>;
  snapshot(
    workspaceId: string,
    worktreeId: string,
    script: DaemonWorktreeSetupScript,
    targetPath: string,
  ): Promise<boolean>;
  create(request: {
    readonly idempotencyKey: string;
    readonly worktree: Omit<CoreWorktreeCreateParams, '_meta'>;
    readonly observer?: WorktreeSetupObserver;
    readonly workflow?: WorkflowSetup;
  }): Promise<DaemonWorktreeWithSetup>;
  cancel(target: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }): Promise<void>;
  closeAdmission(): void;
  stop(): Promise<void>;
}

export interface DaemonWorktreeSetupOptions {
  readonly os: PlatformOperatingSystem;
  readonly workOwnership: WorkOwnershipReader;
  readonly canAccess: (
    owner: RecordedWorkOwnership,
  ) => Promise<boolean | undefined>;
  readonly modAdmissionEnabled: () => boolean;
  readonly authorityId: string;
  readonly dataRoot: string;
  readonly envPrefixes: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly worker: Pick<
    ScriptExecutionWorker,
    'execute' | 'list' | 'observe' | 'logs' | 'get'
  >;
  readonly definitions: Pick<
    DaemonScriptDefinitionsHost,
    'readWorkspace' | 'resolveIn' | 'readLocal'
  >;
  readonly operations: OperationServicePort;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'> | undefined;
  readonly resolveScope: FilesystemScopeResolver;
  readonly userEnvironment: Pick<UserEnvironmentPort, 'ready'>;
  readonly injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'> &
    UserEnvironmentSavedSecretsPort;
  readonly githubPat: () => Pick<VaultFamilyAuthority, 'resolve'> | undefined;
  readonly scriptTimeoutMinutes: () => Promise<number>;
}

type SetupHandle = Pick<DaemonWorktreeWithSetup, 'configured' | 'done'>;

interface LiveSetup {
  readonly controller: AbortController;
  readonly configured: Promise<boolean>;
  readonly done: Promise<DaemonWorktreeSetupOutcome>;
}

const digest = (...parts: readonly string[]): string =>
  createHash('sha256').update(parts.join('\0')).digest('hex');

const INTERRUPTED: DaemonWorktreeSetupOutcome = {
  status: 'interrupted',
  scripts: [],
};

const CANCELLED_RUN: ScriptProcessResult = {
  success: false,
  exitCode: null,
  output: '',
  timedOut: false,
  durationMs: 0,
};

const RUN_STATUSES = ['completed', 'failed', 'skipped'] as const;
const SCRIPT_STATUSES = [
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
] as const;
const TARGETS = ['project', 'workspace-root', 'workspace-repo'] as const;
const LIFECYCLES = ['before-setup', 'setup', 'after-setup'] as const;

const oneOf = <Value extends string>(
  values: readonly Value[],
  value: unknown,
): Value | undefined => values.find((candidate) => candidate === value);

function keptScript({
  logRef: _logRef,
  ...script
}: WorktreeSetupScriptResult): DaemonWorktreeSetupScript {
  void _logRef;
  return script;
}

function readScript(value: unknown): DaemonWorktreeSetupScript | undefined {
  if (!isRecord(value)) return undefined;
  const { scriptKey, runId, repoId, exitCode, timedOut } = value;
  const target = oneOf(TARGETS, value.target);
  const lifecycle = oneOf(LIFECYCLES, value.lifecycle);
  const status = oneOf(SCRIPT_STATUSES, value.status);
  if (
    typeof scriptKey !== 'string' ||
    typeof runId !== 'string' ||
    typeof timedOut !== 'boolean' ||
    (exitCode !== null && typeof exitCode !== 'number') ||
    (repoId !== undefined && typeof repoId !== 'string') ||
    !target ||
    !lifecycle ||
    !status
  )
    return undefined;
  return {
    scriptKey,
    runId,
    target,
    lifecycle,
    ...(repoId !== undefined && { repoId }),
    status,
    exitCode,
    timedOut,
  };
}

function readStored(value: unknown): StoredSetup | undefined {
  if (!isRecord(value) || !Array.isArray(value.scripts)) return undefined;
  const status = oneOf(RUN_STATUSES, value.status);
  const scripts = value.scripts.map(readScript);
  const known = scripts.filter((script) => script !== undefined);
  return status && known.length === scripts.length
    ? {
        status,
        scripts: known,
        ...(value.needsTerminal === true && { needsTerminal: true }),
      }
    : undefined;
}

function toLedger({
  status,
  scripts,
  needsTerminal,
}: StoredSetup): CanopyJsonValue {
  const result = { status, scripts: scripts.map((script) => ({ ...script })) };
  return needsTerminal ? { ...result, needsTerminal } : result;
}

function recordedOutcome(
  operation: OperationRecord,
): DaemonWorktreeSetupOutcome {
  if (operation.status === 'cancelled')
    return { status: 'cancelled', scripts: [] };
  if (operation.status !== 'completed') return INTERRUPTED;
  const stored = readStored(operation.outcome);
  if (!stored) return INTERRUPTED;
  return {
    status: stored.status,
    scripts: stored.scripts,
    ...(stored.needsTerminal && { detail: SETUP_NEEDS_TERMINAL_MESSAGE }),
  };
}

function deleteEnv(
  env: Record<string, string>,
  name: string,
  os: PlatformOperatingSystem,
): void {
  for (const key of Object.keys(env))
    if (key === name || (os === 'win32' && key.toUpperCase() === name))
      delete env[key];
}

export interface WorktreeChildTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}

interface PreparedWorktreeChild {
  readonly environment: DaemonHookEnvironment;
  readonly outputSecrets: WorkerScriptOutputSecrets;
}

export interface WorktreeChildEnvironment {
  readonly requireAccess: (workspaceId: string) => Promise<void>;
  readonly childEnvironment: (
    target: WorktreeChildTarget,
    signal: AbortSignal,
  ) => Promise<DaemonHookEnvironment>;
  readonly prepare: (
    target: WorktreeChildTarget,
    signal: AbortSignal,
  ) => Promise<PreparedWorktreeChild>;
}

export function createWorktreeChildEnvironment(
  options: Pick<
    DaemonWorktreeSetupOptions,
    | 'os'
    | 'workOwnership'
    | 'canAccess'
    | 'modAdmissionEnabled'
    | 'dataRoot'
    | 'envPrefixes'
    | 'environment'
    | 'userEnvironment'
    | 'injector'
    | 'githubPat'
  > & {
    readonly shellVariables?: (
      target: WorktreeChildTarget,
      signal: AbortSignal,
    ) => Promise<DaemonHookShellVariables | undefined>;
  },
): WorktreeChildEnvironment {
  const { os } = options;
  const windows = os === 'win32';
  const isOwn = (name: string): boolean =>
    isCoreDaemonHookVariable(name, options.envPrefixes, windows);

  async function requireAccess(workspaceId: string): Promise<void> {
    const ownership = await options.workOwnership(workspaceId);
    const access =
      ownership.kind === 'unknown'
        ? ownership.unreadable
          ? undefined
          : false
        : await options.canAccess(ownership);
    if (access === undefined)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: "Couldn't check organization membership. Try again.",
        retry: { kind: 'same_idempotency_key' },
      });
    if (!access)
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Project access could not be confirmed.',
        retry: { kind: 'never' },
      });
  }

  async function prepare(
    target: WorktreeChildTarget,
    signal: AbortSignal,
  ): Promise<PreparedWorktreeChild> {
    const { projectId, worktreeId, repoId } = target;
    await requireAccess(projectId);
    signal.throwIfAborted();
    await options.injector.prime(signal);
    await requireAccess(projectId);
    signal.throwIfAborted();
    const shell = await options.shellVariables?.(target, signal);
    signal.throwIfAborted();
    const configured = options.injector.inject({
      runtime: 'canopy',
      workspaceId: projectId,
    });
    const saved = options.injector.savedSecrets();
    const login = await options.userEnvironment.ready(USER_ENVIRONMENT_WAIT_MS);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(
      stripAmbientGitHubTokens(options.environment),
    ))
      if (value !== undefined && (!shell?.all || isOwn(name)))
        env[name] = value;
    if (shell?.all) {
      for (const [name, value] of Object.entries(shell.variables))
        if (!isOwn(name)) env[name] = value;
    } else if (shell) {
      for (const name of HOOK_SHELL_VARIABLES)
        deleteEnv(env, windows ? name.toUpperCase() : name, os);
      Object.assign(
        env,
        pickShellVariables(shell.variables, HOOK_SHELL_VARIABLES, windows)
          .picked,
      );
    }
    if (login.shell !== undefined) env.SHELL ??= login.shell;
    for (const [name, value] of Object.entries(configured)) {
      if (os === 'win32') deleteEnv(env, name.toUpperCase(), os);
      env[name] = value;
    }
    const service = options.environment.PATH ?? options.environment.Path;
    if (login.status.state !== 'resolved' && service !== undefined) {
      deleteEnv(env, 'PATH', os);
      env.PATH = service;
    } else if (login.path.length > 0) {
      deleteEnv(env, 'PATH', os);
      env.PATH = login.path.join(os === 'win32' ? ';' : ':');
    }
    await requireAccess(projectId);
    signal.throwIfAborted();
    const github = await githubToken();
    if (github.token !== undefined) env.GH_TOKEN = github.token;
    env.CONDUCTOR_WORKSPACE_NAME = worktreeId;
    const { envPrefixes } = options;
    setPrefixedEnv(env, envPrefixes, 'WORKSPACE_ID', projectId);
    setPrefixedEnv(env, envPrefixes, 'WORKTREE_NAME', worktreeId);
    setPrefixedEnv(
      env,
      envPrefixes,
      'WORKTREE_DATA_DIR',
      join(
        options.dataRoot,
        'workspaces',
        projectId,
        'worktree-data',
        worktreeStorageKey(projectId, worktreeId),
      ),
    );
    if (repoId !== undefined)
      setPrefixedEnv(env, envPrefixes, 'WORKSPACE_CHILD_REPO_ID', repoId);
    stripHostChildEnvironment(
      env,
      envPrefixes,
      options.modAdmissionEnabled(),
      os === 'win32',
    );
    applyDaemonGuardedChildEnv(env);
    const keyOf = (name: string): string =>
      windows ? name.toUpperCase() : name;
    const present = new Set(Object.keys(env).map(keyOf));
    const leftOut = shell?.leftOut.filter(
      (name) => !isOwn(name) && !present.has(keyOf(name)),
    );
    const allRead =
      github.readable && (await noChatSecretSaved(options.dataRoot));
    return {
      environment: {
        childEnvironment: env,
        ...(leftOut && leftOut.length > 0 && { leftOut }),
      },
      outputSecrets: allRead
        ? {
            state: 'known',
            values: [
              ...saved,
              ...(github.token === undefined
                ? []
                : [{ name: 'GH_TOKEN', value: github.token }]),
            ],
          }
        : { state: 'unreadable' },
    };
  }

  async function githubToken(): Promise<{
    readonly token?: string;
    readonly readable: boolean;
  }> {
    try {
      const resolved = await options.githubPat()?.resolve('execution-secret');
      if (resolved?.kind === 'available')
        try {
          return {
            token: Buffer.from(resolved.material).toString('utf8'),
            readable: true,
          };
        } finally {
          resolved.material.fill(0);
        }
      const saved = await readLegacyCiphertext(resolveLegacyPatPaths(options));
      return { readable: resolved?.kind === 'absent' && saved === null };
    } catch {
      return { readable: false };
    }
  }

  return {
    requireAccess,
    childEnvironment: async (target, signal) =>
      (await prepare(target, signal)).environment,
    prepare,
  };
}

export function createDaemonWorktreeSetups(
  options: DaemonWorktreeSetupOptions,
): DaemonWorktreeSetups {
  const { operations, worker, definitions } = options;
  const { requireAccess, prepare } = createWorktreeChildEnvironment(options);
  const owner = { kind: 'system', id: options.authorityId } as const;
  const live = new Map<string, LiveSetup>();
  const pending = new Map<
    string,
    {
      controller: AbortController;
      admission: Promise<SetupHandle>;
    }
  >();
  const creating = new Map<
    string,
    {
      fingerprint: string;
      result: Promise<DaemonWorktreeWithSetup>;
    }
  >();
  let stopping = false;
  const targetKey = (workspaceId: string, worktreeId: string): string =>
    `${workspaceId}/${worktreeId}`;

  operations.registerDomain({
    domain: DAEMON_WORKTREE_SETUP_KIND,
    kinds: [DAEMON_WORKTREE_SETUP_KIND],
    restartClass: 'lost',
    reconcileOnProcessStart: true,
    reconcileProcessStartFilter: (operation) => operation.owner.id === owner.id,
    cancel: ({ scope }) => {
      const key = targetKey(scope.workspaceId ?? '', scope.worktreeId ?? '');
      (pending.get(key) ?? live.get(key))?.controller.abort();
      return Promise.resolve('requested');
    },
  });

  async function runScript(
    run: WorktreeSetupScriptRun,
    signal: AbortSignal,
    workflow?: WorkflowSetup,
  ): Promise<ScriptProcessResult> {
    if (run.interactive) throw new Error(SETUP_NEEDS_TERMINAL_MESSAGE);
    const { environment, outputSecrets } = await prepare(
      {
        projectId: run.projectId,
        worktreeId: run.worktreeId,
        ...(run.context.kind === 'workspace-repo' && {
          repoId: run.context.repoId,
        }),
      },
      signal,
    );
    await requireAccess(run.projectId);
    if (signal.aborted) return CANCELLED_RUN;
    const ended: { outcome: ScriptProcessOutcome | null } = { outcome: null };
    const unobserve = worker.observe(run.runId, {
      onFinished: (outcome) => {
        ended.outcome = outcome;
      },
    });
    try {
      const { timeoutSeconds } = run;
      const result = await worker.execute(
        {
          scope: { workspaceId: run.projectId, worktreeId: run.worktreeId },
          executionId: run.runId,
          context: run.context,
          command: run.command,
          ...(run.shell && { shell: run.shell }),
          shellStartup: 'interactive',
          timeoutMs:
            timeoutSeconds === null
              ? null
              : Math.min(timeoutSeconds, MAX_SCRIPT_TIMEOUT_SECONDS) * 1000,
          priority: run.backgroundPriority ? 'background' : 'normal',
          record: { script: run.script, invocation: run.invocation },
        },
        signal,
        {
          execution: {
            childEnvironment: environment.childEnvironment,
            scriptSecrets: outputSecrets,
          },
          beforeSpawn: async () => {
            await requireAccess(run.projectId);
            await workflow?.authorize(signal, run.worktreeId);
          },
        },
      );
      return {
        success: result.status === 'success',
        exitCode: result.exitCode,
        output: ended.outcome?.output ?? '',
        timedOut: result.timedOut,
        durationMs: result.durationMs,
      };
    } finally {
      unobserve();
    }
  }

  async function runSetup(
    workspaceId: string,
    worktreeId: string,
    included: readonly string[] | undefined,
    signal: AbortSignal,
    observer: WorktreeSetupObserver,
    workflow?: WorkflowSetup,
  ): Promise<WorktreeSetupRunResult> {
    await workflow?.authorize(signal, worktreeId);
    const target = { projectId: workspaceId, worktreeId };
    const scope = { workspaceId, worktreeId };
    const catalog = await readFilesystemScope(
      scope,
      await options.resolveScope(scope, 'roots'),
      'roots',
    );
    const checkout = (context: WorkerScriptContext): string => {
      const directory = scriptContextDirectory(catalog, scope, context);
      if (directory === null) throw scriptContextUnavailableError();
      return directory;
    };
    const host: WorktreeSetupHost = {
      assertStartAllowed: () => {
        if (signal.aborted) throw new Error(SETUP_CANCELLED_MESSAGE);
      },
      defaultTimeoutSeconds: async () =>
        (await options.scriptTimeoutMinutes()) * 60,
      run: (run) => runScript(run, signal, workflow),
      notify: (_event, invoke) => {
        try {
          void Promise.resolve(invoke()).catch(() => undefined);
        } catch {}
      },
    };
    const workspace = await definitions.readWorkspace(workspaceId);
    if (workspace.kind === 'project') {
      const workspaceRootPath = checkout({ kind: 'project' });
      const resolveScripts = (): ReturnType<typeof definitions.resolveIn> =>
        definitions.resolveIn(
          { kind: 'project', workspaceId },
          { workspaceRootPath },
        );
      if ((await resolveScripts())['setup']?.definition?.interactive === true)
        return needsTerminal();
      const { script, ...result } = await runProjectWorktreeSetup(
        { ...host, resolveScripts },
        target,
        observer,
      );
      return { ...result, scripts: script ? [script] : [] };
    }
    const repos: readonly WorktreeSetupRepo[] = workspace.repos.filter(
      ({ id }) => included === undefined || included.includes(id),
    );
    const workspaceRootPath = checkout({ kind: 'workspace-root' });
    const repoCheckout = (repoId: string): string =>
      checkout({ kind: 'workspace-repo', repoId });
    const resolveRoot = (): ReturnType<typeof definitions.resolveIn> =>
      definitions.resolveIn(
        { kind: 'workspace-root', workspaceId },
        { workspaceRootPath },
      );
    const resolveRepo = (
      repoId: string,
      repoPath: string,
    ): ReturnType<typeof definitions.resolveIn> =>
      definitions.resolveIn(
        { kind: 'workspace-repo', workspaceId, repoId },
        { workspaceRootPath, repoPath },
      );
    const root = await resolveRoot();
    const members = await Promise.all(
      repos.map(({ id }) => resolveRepo(id, repoCheckout(id))),
    );
    if (
      [
        root['before-setup'],
        ...members.map((member) => member['setup']),
        root['after-setup'],
      ].some((script) => script?.definition?.interactive === true)
    )
      return needsTerminal();
    return runWorkspaceWorktreeSetup(
      {
        ...host,
        resolveRootScripts: resolveRoot,
        resolveRepoScripts: resolveRepo,
        repoCheckoutPath: (repoId) => Promise.resolve(repoCheckout(repoId)),
      },
      target,
      repos,
      observer,
    );
  }

  const needsTerminal = (): WorktreeSetupRunResult => ({
    status: 'failed',
    scripts: [],
    detail: SETUP_NEEDS_TERMINAL_MESSAGE,
  });

  function runRecorded(
    controller: AbortController,
    operationId: string,
    workspaceId: string,
    worktreeId: string,
    included: readonly string[] | undefined,
    observer: WorktreeSetupObserver | undefined,
    workflow?: WorkflowSetup,
  ): LiveSetup {
    const key = targetKey(workspaceId, worktreeId);
    const { signal } = controller;
    let markConfigured: (configured: boolean) => void = () => undefined;
    const configured = new Promise<boolean>((resolve) => {
      markConfigured = resolve;
    });
    const done = (async (): Promise<DaemonWorktreeSetupOutcome> => {
      let result: WorktreeSetupRunResult;
      try {
        result = await runSetup(
          workspaceId,
          worktreeId,
          included,
          signal,
          {
            ...observer,
            onResolved: (anyConfigured) => {
              markConfigured(anyConfigured);
              observer?.onResolved?.(anyConfigured);
            },
          },
          workflow,
        );
      } catch (error) {
        result = {
          status: 'failed',
          scripts: [],
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      const stored: StoredSetup = {
        status: result.status,
        scripts: result.scripts.map(keptScript),
        needsTerminal: result.detail === SETUP_NEEDS_TERMINAL_MESSAGE,
      };
      const cutOff = signal.aborted && result.status === 'failed';
      if (!cutOff || !stopping)
        await operations.finishOrRecord(
          operationId,
          cutOff
            ? { status: 'cancelled' }
            : { status: 'completed', outcome: toLedger(stored) },
        );
      if (cutOff)
        return {
          status: stopping ? 'interrupted' : 'cancelled',
          scripts: stored.scripts,
        };
      return {
        status: stored.status,
        scripts: stored.scripts,
        ...(result.detail !== undefined && { detail: result.detail }),
      };
    })().finally(() => {
      live.delete(key);
      markConfigured(false);
    });
    const setup = { controller, configured, done };
    live.set(key, setup);
    return setup;
  }

  function begin(
    creationKey: string,
    workspaceId: string,
    worktreeId: string,
    included: readonly string[] | undefined,
    observer: WorktreeSetupObserver | undefined,
    workflow?: WorkflowSetup,
  ): Promise<SetupHandle> {
    const key = targetKey(workspaceId, worktreeId);
    const running = live.get(key);
    if (running) return Promise.resolve(running);
    const waiting = pending.get(key);
    if (waiting) return waiting.admission;
    if (stopping) return Promise.reject(stoppingError());
    const controller = new AbortController();
    const admission = Promise.resolve()
      .then(() =>
        admit(
          controller,
          creationKey,
          workspaceId,
          worktreeId,
          included,
          observer,
          workflow,
        ),
      )
      .finally(() => {
        pending.delete(key);
      });
    pending.set(key, { controller, admission });
    return admission;
  }

  const setupReceipt = (
    key: string,
    creationKey: string,
  ): OperationReceiptInput => ({
    caller: WORKTREE_SETUP_CALLER.principalId,
    idempotencyKey: key,
    fingerprint: `sha256:${digest(creationKey)}`,
  });

  async function admit(
    controller: AbortController,
    creationKey: string,
    workspaceId: string,
    worktreeId: string,
    included: readonly string[] | undefined,
    observer: WorktreeSetupObserver | undefined,
    workflow?: WorkflowSetup,
  ): Promise<SetupHandle> {
    const key = targetKey(workspaceId, worktreeId);
    const { signal } = controller;
    const settled = (outcome: DaemonWorktreeSetupOutcome): SetupHandle => ({
      configured: Promise.resolve(outcome.scripts.length > 0),
      done: Promise.resolve(outcome),
    });
    const receipt = setupReceipt(key, creationKey);
    const recorded = await operations.lookupReceipt(
      DAEMON_WORKTREE_SETUP_KIND,
      receipt,
    );
    if (recorded.status === 'key-reused')
      return settled({
        status: 'failed',
        scripts: [],
        detail: SETUP_ALREADY_STARTED_MESSAGE,
      });
    if (recorded.status !== 'none')
      return settled(recordedOutcome(recorded.operation));
    const { runs } = await worker.list({
      scope: { workspaceId, worktreeId },
      tailLines: 0,
    });
    if (runs.some(({ execution }) => isSetupRun(execution)))
      return settled({
        status: 'failed',
        scripts: [],
        detail: SETUP_ALREADY_STARTED_MESSAGE,
      });
    const cancelled = (): SetupHandle =>
      settled({ status: stopping ? 'interrupted' : 'cancelled', scripts: [] });
    const request: Parameters<OperationServicePort['admit']>[0] = {
      kind: DAEMON_WORKTREE_SETUP_KIND,
      status: 'running',
      receipt,
      origin: { kind: 'system', sourceId: 'worktree-lifecycle' },
      owner,
      scope: { workspaceId, worktreeId },
      authorityId: options.authorityId,
    };
    const admitted = await operations
      .admit(request, {
        beforeCommit: () => {
          signal.throwIfAborted();
          workflow?.signal.throwIfAborted();
          if (stopping) throw stoppingError();
        },
      })
      .catch((error: unknown) => {
        if (signal.aborted && error === signal.reason) return null;
        throw error;
      });
    if (!admitted) {
      const [record] = await operations.admitInitiatedRuns({
        runs: [
          {
            request,
            finishAs: stopping
              ? { status: 'failed', error: stoppingError().payload }
              : { status: 'cancelled' },
          },
        ],
      });
      if (!record || record.status === 'keyReused')
        return settled({
          status: 'failed',
          scripts: [],
          detail: SETUP_ALREADY_STARTED_MESSAGE,
        });
      return settled(recordedOutcome(record.operation));
    }
    if (admitted.status !== 'accepted')
      return live.get(key) ?? settled(recordedOutcome(admitted.operation));
    if (signal.aborted) {
      if (!stopping)
        await operations.finishOrRecord(admitted.operation.operationId, {
          status: 'cancelled',
        });
      return cancelled();
    }
    return runRecorded(
      controller,
      admitted.operation.operationId,
      workspaceId,
      worktreeId,
      included,
      observer,
      workflow,
    );
  }

  const stoppingError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      message: 'The background service is stopping. Try again.',
      retry: { kind: 'same_idempotency_key' },
    });

  async function hasInteractiveSetup(workspaceId: string): Promise<boolean> {
    const workspace = await definitions.readWorkspace(workspaceId);
    if (workspace.kind === 'project') {
      const local = await definitions.readLocal({
        kind: 'project',
        workspaceId,
      });
      return normalizeScriptDefinition(local?.setup)?.interactive === true;
    }
    const root = await definitions.readLocal({
      kind: 'workspace-root',
      workspaceId,
    });
    const members = await Promise.all(
      workspace.repos.map(({ id: repoId }) =>
        definitions.readLocal({ kind: 'workspace-repo', workspaceId, repoId }),
      ),
    );
    const scripts = [
      root?.['before-setup'],
      root?.['after-setup'],
      ...members.map((member) => member?.setup),
    ];
    return scripts.some(
      (script) => normalizeScriptDefinition(script)?.interactive,
    );
  }

  async function createOnce(
    creationKey: string,
    {
      worktree,
      observer,
      workflow,
    }: Parameters<DaemonWorktreeSetups['create']>[0],
  ): Promise<DaemonWorktreeWithSetup> {
    const dispatcher = options.dispatcher();
    if (!dispatcher || stopping) throw stoppingError();
    await requireAccess(worktree.workspaceId);
    if (workflow) {
      if (await hasInteractiveSetup(worktree.workspaceId))
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: SETUP_NEEDS_TERMINAL_MESSAGE,
          retry: { kind: 'never' },
        });
      await workflow.authorize(workflow.signal);
    }
    if (stopping) throw stoppingError();
    const call = internalWorktreeCreateCall(
      {
        ...WORKTREE_SETUP_CALLER,
        authorityId: options.authorityId,
      },
      worktree,
      creationKey,
    );
    const created = CoreWorktreeCreateResultSchema.parse(
      await dispatcher.instruction(
        'core.worktree.create',
        call.params,
        call.options,
      ),
    );
    const { worktreeId, branchName } = created;
    if (worktreeId === undefined || created.setupPhase === 'git-pending')
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: "The worktree's checkout isn't ready, so no setup ran.",
        retry: { kind: 'same_idempotency_key' },
      });
    if (workflow) {
      await workflow.created(worktreeId);
      workflow.signal.throwIfAborted();
    }
    const { configured, done } = await begin(
      creationKey,
      worktree.workspaceId,
      worktreeId,
      worktree.includedRepositoryIds,
      observer,
      workflow,
    );
    return {
      worktreeId,
      ...(branchName !== undefined && { branchName }),
      configured,
      done,
    };
  }

  async function drain(key: string): Promise<void> {
    const waiting = pending.get(key);
    const setup = live.get(key);
    (waiting ?? setup)?.controller.abort();
    const handle = waiting ? await waiting.admission : setup;
    await handle?.done;
  }

  function closeAdmission(): void {
    stopping = true;
    for (const setup of pending.values()) setup.controller.abort();
    for (const setup of live.values()) setup.controller.abort();
  }

  return {
    closeAdmission,
    recorded: async (workspaceId, worktreeId, idempotencyKey) => {
      const key = targetKey(workspaceId, worktreeId);
      const saved = await operations.lookupReceipt(
        DAEMON_WORKTREE_SETUP_KIND,
        setupReceipt(key, digest('worktree-setup', idempotencyKey)),
      );
      if (
        saved.status === 'none' ||
        saved.status === 'key-reused' ||
        saved.status === 'replay-expired'
      )
        return undefined;
      const current = live.get(key);
      if (current) return current;
      const outcome = recordedOutcome(saved.operation);
      if (
        saved.operation.status === 'completed' &&
        outcome.status === 'interrupted'
      )
        return undefined;
      return {
        configured: Promise.resolve(outcome.scripts.length > 0),
        done: Promise.resolve(outcome),
      };
    },
    snapshot: async (workspaceId, worktreeId, script, targetPath) => {
      const { run } = await worker.get({
        scope: { workspaceId, worktreeId },
        scriptKey: script.scriptKey,
        tailLines: 0,
      });
      if (run?.execution.executionId !== script.runId) return false;
      const result = await worker.logs.snapshot({
        ref: {
          projectId: workspaceId,
          worktreeId,
          script: run.execution.script,
          runId: script.runId,
        },
        targetPath,
      });
      return result.status === 'copied';
    },
    create: (request) => {
      const creationKey = digest('worktree-setup', request.idempotencyKey);
      const parsed = CoreWorktreeCreateParamsSchema.safeParse({
        ...request.worktree,
        _meta: { idempotencyKey: creationKey },
      });
      if (!parsed.success)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Invalid worktree parameters.',
            retry: { kind: 'never' },
          }),
        );
      const { _meta, ...worktree } = parsed.data;
      void _meta;
      const fingerprint = fingerprintW5Parameters(worktree);
      const current = creating.get(creationKey);
      if (current) {
        if (current.fingerprint !== fingerprint)
          return Promise.reject(
            new CanopyOperationError({
              kind: 'conflict',
              message: 'This key was used with different worktree parameters.',
              retry: { kind: 'never' },
            }),
          );
        return current.result;
      }
      const next = createOnce(creationKey, { ...request, worktree }).finally(
        () => {
          creating.delete(creationKey);
        },
      );
      creating.set(creationKey, { fingerprint, result: next });
      return next;
    },
    cancel: ({ workspaceId, worktreeId }) =>
      drain(targetKey(workspaceId, worktreeId)),
    stop: async () => {
      closeAdmission();
      const keys = new Set([...pending.keys(), ...live.keys()]);
      await Promise.all([...keys].map(drain));
    },
  };
}
