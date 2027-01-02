import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { readFilesystemScope } from '@canopy/core-runtime/node';
import { redeemExecutionSecrets } from '@canopy/core-runtime/node/execution-secrets';
import {
  runScriptRemotely,
  scriptContextDirectory,
  type RemoteScriptRunOutcome,
  type RemoteScriptTransport,
  type ScriptExecutionWorker,
} from '@canopy/core-runtime/node/script/execution';
import { recordScriptStopRoute } from '@canopy/desktop-shared/node/work-counters';
import { getResolvedCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  CanopyHostExecutionSchema,
  CORE_SCRIPT_GRANTS,
  WORKER_SCRIPT_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyHostExecution,
  type WorkerScriptExecuteParams,
  type WorkerScriptExecuteResult,
  type WorkerScriptExecution,
  type WorkerScriptOutputSecrets,
  type WorkerScriptExecutionStopParams,
  type WorkerScriptExecutionStopResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
  type ElectronDaemonGetOptions,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDaemonScopeResolver } from '../canopy-runtime/daemon-scope-resolver';
import {
  recordDaemonRoute,
  recordDaemonRouteDecision,
  type DaemonRouteNote,
} from '../canopy-runtime/daemon-route-telemetry';
import { getDesktopExecutionSecrets } from '../execution-secrets/owner';
import { DaemonScriptRuns } from './daemon-script-runs';
import { logMainProcessWarn } from './main-process-logging';
import { resolveScriptRunDir } from './paths';
import { desktopScriptWorker, setExternalScriptRuns } from './script-runner';
import { assertWorkspaceTargetRuntimeStartAllowed } from './workspace-target-exclusion';

export const DAEMON_SCRIPT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface DaemonScriptRouteContext {
  readonly localWindow: boolean;
  readonly lifecycle?: boolean;
}

export interface DaemonScriptRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly context: DaemonScriptRouteContext | undefined;
  readonly daemonLatched: boolean;
}

function isDaemonScriptPlatformEligible(
  platform: PlatformOperatingSystem | null,
): boolean {
  return platform !== null && DAEMON_SCRIPT_PLATFORMS[platform] === true;
}

export function daemonScriptRouteExclusion(
  input: DaemonScriptRouteInput,
): 'platform' | 'caller' | 'latched' | null {
  if (!isDaemonScriptPlatformEligible(input.platform)) return 'platform';
  if (input.context?.localWindow !== true && input.context?.lifecycle !== true)
    return 'caller';
  if (input.daemonLatched) return 'latched';
  return null;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonScripts(
  context: DaemonScriptRouteContext | undefined,
): boolean {
  const exclusion = daemonScriptRouteExclusion({
    platform: hostPlatform(),
    context,
    daemonLatched: getElectronDaemonHealth().isLatched(),
  });
  if (exclusion !== null) recordDaemonRoute('scripts', exclusion);
  return exclusion === null;
}

export function noteDaemonScriptFallback(error: unknown): boolean {
  const reason = daemonUnreachableReason(error);
  if (reason === null) return false;
  getElectronDaemonHealth().noteFallback('scripts', reason);
  return true;
}

const owner = new AbortController();

async function scriptCaller(
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
): Promise<CanopyCallerDescriptor> {
  getElectronDaemonHealth().setConsumerEnabled('scripts', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants,
  };
}

async function scriptSession(): Promise<
  ElectronDaemonSession<ElectronDaemonClient>
> {
  return getElectronDaemonConnections().get(
    await scriptCaller('electron-main:scripts', [
      WORKER_SCRIPT_GRANTS.execute,
      WORKER_SCRIPT_GRANTS.read,
      CORE_SCRIPT_GRANTS.read,
      CORE_SCRIPT_GRANTS.write,
    ]),
    owner.signal,
  );
}

async function client(): Promise<ElectronDaemonClient> {
  return (await scriptSession()).client;
}

async function scriptDefinitionSession(
  options?: ElectronDaemonGetOptions<ElectronDaemonClient>,
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  return getElectronDaemonConnections().get(
    await scriptCaller('electron-main:script-actions', [
      CORE_SCRIPT_GRANTS.write,
    ]),
    owner.signal,
    options,
  );
}

export async function daemonScriptDefinitionSession(): Promise<ElectronDaemonClient> {
  return (await scriptDefinitionSession()).client;
}

export type DaemonScriptDefinitionWrite =
  | 'core.script.definition.upsert'
  | 'core.script.definition.delete';

const SCRIPT_DEFINITION_CLAIM_BOUND_MS = 10_000;

async function claimScriptDefinitionSession(
  operation: DaemonScriptDefinitionWrite,
  signal: AbortSignal,
): Promise<ElectronDaemonClient | null> {
  const { adoptSurvivingDaemonOwner } =
    await import('../canopy-runtime/daemon-linear-issue-search-route');
  if (!(await adoptSurvivingDaemonOwner())) return null;
  const current = await scriptDefinitionSession();
  if (current.client.manifest.has('operations', operation))
    return current.client;
  while (!signal.aborted) {
    try {
      const replaced = await scriptDefinitionSession({
        reprobe: true,
        replacing: [current],
      });
      return replaced.client;
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !(await getElectronDaemonConnections().idle?.(error, signal))
      )
        throw error;
    }
  }
  return null;
}

export async function provenDaemonScriptDefinitionSession(
  operation: DaemonScriptDefinitionWrite,
): Promise<ElectronDaemonClient | null> {
  const bound = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      claimScriptDefinitionSession(operation, bound.signal).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(
          () => resolve(null),
          SCRIPT_DEFINITION_CLAIM_BOUND_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    bound.abort();
  }
}

async function onSession<T>(
  call: (session: ElectronDaemonClient) => Promise<T>,
  unsent?: (error: unknown) => void,
): Promise<T> {
  const session = await client().catch((error: unknown) => {
    unsent?.(error);
    throw error;
  });
  try {
    return await call(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

export function daemonScriptSession(): Promise<ElectronDaemonClient> {
  return client();
}

export function onDaemonScriptSession<T>(
  call: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  return onSession(call);
}

export function scriptStopDaemonUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.script.daemonUnavailable',
    message:
      "The background service isn't reachable, so this run wasn't stopped. Try again.",
    retry: { kind: 'same_idempotency_key' },
  });
}

export function scriptStopOutcomeUnknownError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.script.outcomeUnknown',
    message:
      "The background service stopped answering before this Stop's outcome was known. The run may have stopped; its status will show it.",
    retry: { kind: 'never' },
  });
}

const SCRIPT_STOP_RESEND_RECONNECT_MS = 10_000;

function reconnected(
  session: ElectronDaemonSession<ElectronDaemonClient>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unregister: (() => void) | undefined;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.signal.removeEventListener('abort', ended);
      unregister?.();
      if (error) reject(error);
      else resolve();
    };
    const ended = (): void =>
      settle(new Error('The daemon session ended before it reconnected.'));
    const timer = setTimeout(
      () => settle(new Error('The daemon did not reconnect in time.')),
      SCRIPT_STOP_RESEND_RECONNECT_MS,
    );
    if (session.signal.aborted) {
      ended();
      return;
    }
    session.signal.addEventListener('abort', ended, { once: true });
    const remove = session.lease.register(
      `script-stop-resend:${randomUUID()}`,
      (_lease, connected) => {
        if (!connected.signal.aborted) settle();
      },
    );
    if (settled) remove();
    else unregister = remove;
  });
}

export async function stopScriptInDaemon(
  params: WorkerScriptExecutionStopParams,
  idempotencyKey: string,
): Promise<WorkerScriptExecutionStopResult> {
  const unavailable = (): CanopyOperationError => {
    recordScriptStopRoute('daemon.unavailable');
    return scriptStopDaemonUnavailableError();
  };
  if (getElectronDaemonHealth().isLatched()) throw unavailable();
  const send = (
    session: ElectronDaemonClient,
  ): Promise<WorkerScriptExecutionStopResult> =>
    session.instruction('worker.script.execution.stop', params, {
      metadata: { idempotencyKey },
    });
  let session: ElectronDaemonClient;
  try {
    session = await client();
  } catch {
    throw unavailable();
  }
  let answer: WorkerScriptExecutionStopResult;
  try {
    answer = await send(session);
  } catch (error) {
    if (!session.signal.aborted || owner.signal.aborted) {
      recordScriptStopRoute('daemon.refused');
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    try {
      const next = await scriptSession();
      await reconnected(next);
      answer = await send(next.client);
    } catch {
      recordScriptStopRoute('daemon.outcomeUnknown');
      throw scriptStopOutcomeUnknownError();
    }
  }
  recordScriptStopRoute('daemon.served');
  return answer;
}

function transportFor(
  worker: ScriptExecutionWorker,
  fenced: () => boolean,
  onUnsent: (why: 'fenced' | 'session', error?: unknown) => void,
): RemoteScriptTransport {
  return {
    openOutput: async (params, onFrame) => {
      const session = await client();
      const handle = await session.openStream(
        'worker.script.execution.output',
        params,
      );
      let ended = false;
      const end = (completed: boolean): void => {
        if (ended) return;
        ended = true;
        onFrame({ kind: 'end', completed });
      };
      const dropped = (): void => end(false);
      session.signal.addEventListener('abort', dropped, { once: true });
      const unsubscribe = handle.onFrame((frame) => {
        if (ended) return;
        if (frame.kind === 'end') {
          session.signal.removeEventListener('abort', dropped);
          end(frame.outcome === 'completed');
          return;
        }
        onFrame({ kind: 'item', item: frame.item });
      });
      return {
        close: (): void => {
          ended = true;
          session.signal.removeEventListener('abort', dropped);
          unsubscribe();
          handle.close();
        },
      };
    },
    execute: (params, options) => {
      let sent = true;
      return onSession(
        (session) => {
          if (fenced()) {
            sent = false;
            onUnsent('fenced');
            throw new Error('The run was fenced before its send.');
          }
          return session.instruction('worker.script.execute', params, {
            metadata: { idempotencyKey: options.idempotencyKey },
            execution: options.execution,
          });
        },
        (error) => {
          sent = false;
          onUnsent('session', error);
        },
      ).catch((error: unknown) => {
        throw sent ? error : new Error('The run was not sent.');
      });
    },
    cancel: (params, options) =>
      onSession((session) =>
        session.instruction('worker.script.execution.cancel', params, {
          metadata: { idempotencyKey: options.idempotencyKey },
        }),
      ),
    readRun: async (scope, scriptKey) =>
      (await worker.get({ scope, scriptKey, tailLines: 0 })).run?.execution ??
      null,
    isUnreachable: (error) => daemonUnreachableReason(error) !== null,
  };
}

function hostExecution(
  env: NodeJS.ProcessEnv,
  scriptSecrets: WorkerScriptOutputSecrets | undefined,
): CanopyHostExecution | null {
  const childEnvironment: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (key === '' || key.includes('=') || key.includes('\0')) continue;
    if (value.includes('\0')) continue;
    childEnvironment[key] = value;
  }
  const parsed = CanopyHostExecutionSchema.safeParse({
    childEnvironment,
    ...(scriptSecrets && { scriptSecrets }),
  });
  return parsed.success ? parsed.data : null;
}

async function canonical(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

export function isDaemonScriptRunLogPlace(scope: {
  readonly workspaceId: string;
  readonly worktreeId: string;
}): boolean {
  try {
    return (
      relative(
        getResolvedCanopyDataDir().path,
        resolveScriptRunDir(scope.workspaceId, scope.worktreeId),
      ) ===
      join(
        'workspaces',
        scope.workspaceId,
        'script-runs',
        worktreeStorageKey(scope.workspaceId, scope.worktreeId),
      )
    );
  } catch {
    return false;
  }
}

async function samePlace(
  params: WorkerScriptExecuteParams,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  cwd: string,
): Promise<boolean> {
  try {
    if (!isDaemonScriptRunLogPlace(scope)) return false;
    const catalog = await readFilesystemScope(
      scope,
      await (
        await getDaemonScopeResolver()
      )(scope, 'roots'),
      'roots',
    );
    const directory = scriptContextDirectory(catalog, scope, params.context);
    if (directory === null) return false;
    const [wanted, daemon] = await Promise.all([
      canonical(cwd),
      canonical(directory),
    ]);
    return wanted !== null && wanted === daemon;
  } catch {
    return false;
  }
}

function withoutSecrets(
  params: WorkerScriptExecuteParams,
): WorkerScriptExecuteParams {
  const forwarded = { ...params };
  delete forwarded.secrets;
  return forwarded;
}

export function executeScriptInDaemon(
  args: Parameters<typeof executeScriptRoute>[0],
): ReturnType<typeof executeScriptRoute> {
  return recordDaemonRouteDecision('scripts', (note) =>
    executeScriptRoute(args, note),
  );
}

async function executeScriptRoute(
  args: {
    readonly params: WorkerScriptExecuteParams;
    readonly signal: AbortSignal;
    readonly worker: ScriptExecutionWorker;
  },
  note: DaemonRouteNote<'scripts'>,
): Promise<{
  readonly result: WorkerScriptExecuteResult;
  readonly servedByDaemon: boolean;
}> {
  const { params, signal, worker } = args;
  const redeemed = await redeemExecutionSecrets(
    getDesktopExecutionSecrets(),
    { operation: 'worker.script.execute', key: params.executionId },
    params.secrets,
    signal,
  );
  const place = await (
    await import('./script-execution-place')
  ).resolveScriptExecutionPlace(params.scope, params.context, redeemed);
  const inProcess = async (
    runSignal: AbortSignal = signal,
  ): Promise<{
    readonly result: WorkerScriptExecuteResult;
    readonly servedByDaemon: boolean;
  }> => ({
    result: await worker.execute(params, runSignal, { secrets: redeemed }),
    servedByDaemon: false,
  });

  const { record } = params;
  const { workspaceId, worktreeId } = params.scope;
  if (
    record === undefined ||
    workspaceId === undefined ||
    worktreeId === undefined
  ) {
    note('scope');
    return inProcess();
  }
  const hidden = await worker.secretsToHide(params.scope, redeemed, place.cwd);
  const scriptSecrets =
    hidden.state === 'known' && hidden.values.length === 0 ? undefined : hidden;
  const execution = hostExecution(place.env, scriptSecrets);
  if (execution === null) {
    note('environment');
    return inProcess();
  }
  const scope = { workspaceId, worktreeId };
  if (!(await samePlace(params, scope, place.cwd))) {
    note('place');
    return inProcess();
  }
  let session: ElectronDaemonClient;
  try {
    session = await client();
  } catch (error) {
    note(noteDaemonScriptFallback(error) ? 'unreachable' : 'refused');
    return inProcess();
  }
  if (scriptSecrets && isAdmittedAnotherBuildDaemon(session.identity)) {
    note('refused');
    return inProcess();
  }

  assertWorkspaceTargetRuntimeStartAllowed(workspaceId, worktreeId);
  const entry = daemonScriptRuns.begin({
    projectId: workspaceId,
    worktreeId,
    scriptKey: record.script.scriptKey,
    runId: params.executionId,
    kind: 'script',
    script: record.script,
    invocation: record.invocation,
    logRef: {
      projectId: workspaceId,
      worktreeId,
      script: record.script,
      runId: params.executionId,
    },
  });
  try {
    const relay = worker.relay(params.executionId);
    const cancelled = (): {
      result: WorkerScriptExecuteResult;
      servedByDaemon: boolean;
    } => {
      relay.finished({
        success: false,
        exitCode: null,
        output: '',
        timedOut: false,
        durationMs: 0,
        outputBytes: 0,
        outputTruncated: false,
        failure: null,
      });
      return {
        result: {
          executionId: params.executionId,
          status: 'cancelled',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          outputBytes: 0,
          outputTruncated: false,
          recorded: false,
        },
        servedByDaemon: false,
      };
    };
    let unsent: 'fenced' | 'session' | null = null;
    let sessionError: unknown = null;
    const outcome = await runScriptRemotely(
      transportFor(
        worker,
        () => entry.fenced() || signal.aborted,
        (why, error) => {
          unsent = why;
          sessionError = error;
        },
      ),
      {
        params: withoutSecrets(params),
        execution,
        signal: AbortSignal.any([signal, entry.signal]),
        relay: {
          started: (): void => {
            note('served');
            relay.processStarted();
            entry.markStarted();
          },
          lines: (lines): void => relay.lines(lines),
        },
        createIdempotencyKey: randomUUID,
      },
    ).catch((error: unknown): RemoteScriptRunOutcome | null => {
      if (unsent === null) throw error;
      return unsent === 'fenced'
        ? null
        : {
            kind: 'not-started',
            reason:
              daemonUnreachableReason(sessionError) === null
                ? 'refused'
                : 'unreachable',
          };
    });
    if (outcome === null) return cancelled();
    if (outcome.kind === 'not-started') {
      note(outcome.reason === 'unreachable' ? 'unreachable' : 'refused');
      if (outcome.reason === 'unreachable')
        getElectronDaemonHealth().noteFallback('scripts', 'connection_lost');
      else
        logMainProcessWarn(
          'Daemon scripts are unavailable; running the script in the app.',
        );
      if (entry.fenced() || signal.aborted) return cancelled();
      entry.end();
      return await inProcess(AbortSignal.any([signal, entry.signal]));
    }
    const { result, output } = outcome;
    relay.finished({
      success: result.status === 'success',
      exitCode: result.exitCode,
      output,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      outputBytes: result.outputBytes,
      outputTruncated: result.outputTruncated,
      failure: null,
    });
    entry.settle(result);
    note('served');
    return { result, servedByDaemon: true };
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  } finally {
    entry.end();
  }
}

async function sweepDaemonScriptRuns(
  projectId: string,
  worktreeId: string,
  include?: (execution: WorkerScriptExecution) => boolean,
): Promise<void> {
  if (!isDaemonScriptPlatformEligible(hostPlatform())) return;
  try {
    const scope = { workspaceId: projectId, worktreeId };
    const local = new Set(
      desktopScriptWorker.registry
        .list()
        .flatMap((tracking) => tracking.runId ?? tracking.logRef?.runId ?? []),
    );
    const admit =
      include ??
      ((execution: WorkerScriptExecution): boolean =>
        execution.status === 'running' && !local.has(execution.executionId));
    const { runs } = await desktopScriptWorker.list({ scope, tailLines: 0 });
    const scriptKeys = new Set(
      runs
        .filter(({ execution }) => admit(execution))
        .map(({ execution }) => execution.script.scriptKey),
    );
    if (scriptKeys.size === 0) return;
    const deadline = AbortSignal.timeout(10_000);
    const expired = new Promise<never>((_resolve, reject) => {
      deadline.addEventListener(
        'abort',
        () => reject(new Error('The daemon did not answer the drain in time.')),
        {
          once: true,
        },
      );
    });
    expired.catch(() => undefined);
    const drains = await Promise.race([
      expired,
      Promise.allSettled(
        Array.from(scriptKeys, (scriptKey) =>
          onSession((session) =>
            session.instruction(
              'worker.script.execution.cancel',
              { scope, scriptKey, drain: true },
              {
                metadata: { idempotencyKey: randomUUID() },
                signal: deadline,
              },
            ),
          ),
        ),
      ),
    ]);
    for (const drain of drains)
      if (drain.status === 'rejected')
        logMainProcessWarn('Daemon script runs were not drained.', {
          reason: 'daemon refused or unreachable',
        });
  } catch {
    logMainProcessWarn('Daemon script runs were not drained.', {
      reason: 'daemon refused or unreachable',
    });
  }
}

export const DAEMON_SETUP_CANCEL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

async function setupCancelSession(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('scripts', true);
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-setup-cancel',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.worktree.write'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

async function cancelDaemonWorktreeSetup(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const platform = hostPlatform();
  if (
    platform === null ||
    !DAEMON_SETUP_CANCEL_PLATFORMS[platform] ||
    getElectronDaemonHealth().isLatched()
  )
    return;
  const deadlineAt = Date.now() + 10_000;
  const deadline = AbortSignal.timeout(deadlineAt - Date.now());
  const call = (async (): Promise<void> => {
    const session = await setupCancelSession();
    await session.instruction(
      'core.worktree.setup.cancel',
      { workspaceId: projectId, worktreeId },
      {
        metadata: { deadlineAt: new Date(deadlineAt).toISOString() },
        signal: deadline,
      },
    );
  })();
  call.catch(() => undefined);
  const expired = new Promise<never>((_resolve, reject) => {
    deadline.addEventListener(
      'abort',
      () => reject(new Error('The daemon did not answer in time.')),
      { once: true },
    );
  });
  expired.catch(() => undefined);
  try {
    await Promise.race([call, expired]);
  } catch (error) {
    noteDaemonScriptFallback(error);
    logMainProcessWarn('The daemon did not cancel the worktree setup.', {
      reason: 'daemon refused or unreachable',
    });
  }
}

export const daemonScriptRuns: DaemonScriptRuns = new DaemonScriptRuns({
  sweep: sweepDaemonScriptRuns,
  cancelSetup: cancelDaemonWorktreeSetup,
});
setExternalScriptRuns(daemonScriptRuns);
