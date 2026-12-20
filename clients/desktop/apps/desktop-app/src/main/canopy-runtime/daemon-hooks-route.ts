import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { HookAction } from '@canopy/desktop-shared/hooks';
import type {
  HookDescriptor,
  HookRunRequest,
  HookRunResponse,
  HookRunSnapshot,
  HookStopRequest,
  InspectHookChatPluginDependenciesRequest,
  InspectHookChatPluginDependenciesResponse,
  LoadWorktreeHookRunsRequest,
} from '@canopy/desktop-shared/types';
import type { InitiatedWorkRunControl } from '@canopy/core-runtime/node/initiated-work';
import {
  isPlannedHookAction,
  planHookAction,
} from '@canopy/core-runtime/node/initiated-work/hook-action-plan';
import {
  CanopyHostExecutionSchema,
  CORE_HOOK_RUN_FIRING_REVISION,
  CORE_HOOK_RUN_GATE_OUTCOME_REVISION,
  CORE_HOOK_RUN_GRANTS,
  CORE_HOOK_RUN_MANUAL_FIRING_REVISION,
  CORE_HOOK_RUN_TIMEOUT_MAX_SECONDS,
  type CanopyCallerDescriptor,
  type CanopyHostExecution,
  type CoreHookDescriptor,
  type CoreHookInstalledCatalogSummary,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  type CoreHookRunEvent,
  type CoreHookRunRecord,
  type CoreHookRunSnapshot,
  type CoreHookRunStartResult,
  type CoreHookRunTarget,
  type InitiatedWorkHookOriginContext,
} from '@canopy/protocol/canopy-core';
import type { HookRunLogRef } from '../lib/hook-log-store';
import {
  isHooksHeldForShutdown,
  launchDaemonHookAction,
  notifyExternalActiveHookRunsChanged,
  type DaemonHookTerminal,
  registerDaemonHookExecutor,
  registerDaemonHookTeardown,
  registerExternalActiveHookRunProvider,
  serializeHookTargetExecution,
  type RunHookOptions,
} from '../lib/hook-runner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import { assertWritableScope } from '../lib/read-only-scope';
import { validateId } from '../lib/validation';
import { isStoredHookAction } from '../lib/workspace-persistence';
import { assertWorkspaceTargetRuntimeStartAllowed } from '../lib/workspace-target-exclusion';
import { buildWorktreeDataEnv } from '../lib/worktree-data-env';
import {
  listedPluginName,
  samePluginName,
} from '../plugins/shared-plugin-identity';
import { loadShareablePluginCatalog } from '../plugins/shareable-plugin-resolution';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import { assertNotSplitLocked } from '../services/split-lock-service';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's daemon route for hook runs (`core.initiatedWork.hookRun.*`,
 * CAN-3166). On selected hosts, requests from every caller main admitted for
 * `hook:run`, `hook:stop`, `hook:load-worktree-runs` and
 * `hook:inspect-chat-plugin-dependencies` route to `core-daemon`, which runs
 * hook command processes and streams live `started`, `output` and `complete`
 * frames over `core.initiatedWork.hookRun.events`.
 *
 * Automatic firings main admitted (PR triggers, pre-commit failure, restart
 * recovery) run on the daemon too, from inside main's engine run (CAN-9909
 * H1, `runFiredHookInDaemon`); the daemon asks main to launch their chats,
 * workflows (CAN-9913 H1) and interactive terminals (H2b,
 * `answerDaemonHookAction`).
 *
 * Safety invariants:
 * - Every caller main's dispatcher admitted (window, Remote Control, relay,
 *   agent action, wire) and admitted automatic firings route to the daemon on
 *   main's own proven-peer session (R1 DEBT, CAN-9913).
 * - core-daemon is the only writer of the `hook_invocations` run logs
 *   (CAN-9909): no hook runs in Electron main. A daemon that doesn't offer
 *   hook runs to this desktop (older manifest, attached unproven peer), a
 *   `hostActionRequired` refusal, an environment the daemon can't carry, an
 *   unselected host, a latched or unreachable daemon and a lapsed lease all
 *   fail `hook:run` and automatic firings closed before anything is sent.
 *   Once `hookRun.start` is in flight, a dropped connection fails the run as
 *   outcome unknown, never re-run.
 * - `hook:load-worktree-runs`, run history (`hookRun.history`) and
 *   `hook:inspect-chat-plugin-dependencies` fail closed as `unavailable` on
 *   an outage (CAN-9913 PR 7.11d); run history is never read from disk here.
 *   `hook:stop` still cancels main's engine registrations of daemon runs; on
 *   an outage it cancels them first, then fails as `unavailable`.
 */

/** Which hosts route hook runs to the daemon. */
export const DAEMON_HOOK_RUNS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the proven peer of the daemon it spawned
  // (CAN-5771 D19, #13001). An attached desktop is no peer: the daemon
  // offers it no hook runs, so on every OS it is refused before anything is
  // sent and runs no hook at all (CAN-9909, accepted).
  win32: true,
};

export interface DaemonHookRunCallbacks {
  readonly onStarted?: (hook: HookDescriptor, runId: string) => void;
  readonly onOutput?: (
    hook: HookDescriptor,
    lines: string[],
    runId: string,
    activeActionIndex?: number,
  ) => void;
  readonly onComplete?: (
    hook: HookDescriptor,
    result: HookRunResponse,
    runId: string,
  ) => void;
  /** The window a manual run's chats and workflows launch for (CAN-9913 H1b). */
  readonly getWindow?: RunHookOptions['getWindow'];
}

interface TrackedDaemonHookRun {
  readonly runId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
  readonly hookKey: string;
  readonly abortQueued: () => void;
}

interface UncertainDaemonHookScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}

const activeDaemonHookRuns = new Map<string, TrackedDaemonHookRun>();
/**
 * Scopes whose `hookRun.start` lost its transport connection after send so the
 * daemon may still be executing; retained until daemon teardown confirms stop.
 */
const uncertainDaemonHookScopes = new Map<string, UncertainDaemonHookScope>();

function uncertainScopeKey(scope: UncertainDaemonHookScope): string {
  return `${scope.projectId}\0${scope.worktreeId}\0${scope.repoId ?? ''}`;
}

const MAX_UNCERTAIN_DAEMON_HOOK_SCOPES = 128;

function recordUncertainDaemonHookScope(scope: UncertainDaemonHookScope): void {
  const key = uncertainScopeKey(scope);
  if (uncertainDaemonHookScopes.has(key)) {
    uncertainDaemonHookScopes.delete(key);
  } else if (
    uncertainDaemonHookScopes.size >= MAX_UNCERTAIN_DAEMON_HOOK_SCOPES
  ) {
    const oldest = uncertainDaemonHookScopes.keys().next().value;
    if (oldest !== undefined) {
      uncertainDaemonHookScopes.delete(oldest);
    }
  }
  uncertainDaemonHookScopes.set(key, scope);
}

function hasUncertainDaemonHookScope(args: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}): boolean {
  for (const scope of uncertainDaemonHookScopes.values()) {
    if (
      scope.projectId === args.projectId &&
      scope.worktreeId === args.worktreeId &&
      (args.repoId === undefined || scope.repoId === args.repoId)
    ) {
      return true;
    }
  }
  return false;
}

function clearUncertainDaemonHookScopes(args: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}): void {
  for (const [key, scope] of uncertainDaemonHookScopes.entries()) {
    if (
      scope.projectId === args.projectId &&
      scope.worktreeId === args.worktreeId &&
      (args.repoId === undefined || scope.repoId === args.repoId)
    ) {
      uncertainDaemonHookScopes.delete(key);
    }
  }
}

function buildHookKeyForTarget(
  target: CoreHookRunTarget,
  triggerName: string,
): string {
  return target.kind === 'workspace-repo'
    ? `${target.kind}:${target.repoId}:${triggerName}`
    : `${target.kind}:${triggerName}`;
}

function abortQueuedDaemonRuns(
  predicate: (run: TrackedDaemonHookRun) => boolean,
): boolean {
  let matched = false;
  for (const run of activeDaemonHookRuns.values()) {
    if (predicate(run)) {
      matched = true;
      run.abortQueued();
    }
  }
  return matched;
}

let hookRunBindingsRegistered = false;

/**
 * Registers daemon hook liveness, active-target, and teardown bindings lazily
 * after module initialization to avoid circular-import TDZ with `hook-runner`.
 */
export function ensureDaemonHookRunBindings(): void {
  if (hookRunBindingsRegistered) return;
  hookRunBindingsRegistered = true;
  registerExternalActiveHookRunProvider(() =>
    Array.from(activeDaemonHookRuns.values(), (run) => ({
      projectId: run.projectId,
      worktreeId: run.worktreeId,
    })),
  );
  registerDaemonHookTeardown({
    stopForRepoTarget: (args) => stopWorktreeHooksInDaemon(args),
    stopForWorktree: (args) => stopWorktreeHooksInDaemon(args),
    stopAll: () => stopAllDaemonHooks(),
  });
  registerDaemonHookExecutor((options, control) =>
    runFiredHookInDaemon(options, control),
  );
}

export interface DaemonHookRunsClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly openStream: ElectronDaemonClient['openStream'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<
    ElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: whether this host is selected. */
export function selectDaemonHookRuns(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_HOOK_RUNS_PLATFORMS[platform] === true;
}

function isDaemonLatched(): boolean {
  return getElectronDaemonHealth().isLatched();
}

/** A selected hook route the daemon can't serve now; nothing was sent or run. */
function hookRunsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

/**
 * The daemon can't take this run and main never runs hooks itself
 * (CAN-9909): nothing was sent or run, and nothing was written.
 */
function hookRunRefused(
  operation: string,
  reason: string,
  code?: string,
): CanopyOperationError {
  logUnavailable(operation, reason, code);
  return hookRunsUnavailable();
}

/** The daemon may still be running the hook: never re-run it here. */
function hookRunOutcomeUnknown(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The background service disconnected while the hook was running. Check the hook log before trying again.',
    retry: { kind: 'never' },
  });
}

const owner = new AbortController();

async function hookRunsSession(): Promise<DaemonHookRunsClient> {
  getElectronDaemonHealth().setConsumerEnabled('hook_runs', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:hook-runs',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_HOOK_RUN_GRANTS.read, CORE_HOOK_RUN_GRANTS.execute],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

function toHostHookDescriptor(
  descriptor: CoreHookDescriptor,
): HookDescriptor | null {
  const actions: HookAction[] = [];
  for (const action of descriptor.actions) {
    if (!isStoredHookAction(action)) return null;
    actions.push(action);
  }
  return {
    hookKey: descriptor.hookKey,
    triggerName: descriptor.triggerName,
    label: descriptor.label,
    actions,
    target: descriptor.target,
    ...(descriptor.repoId !== undefined ? { repoId: descriptor.repoId } : {}),
    ...(descriptor.repoName !== undefined
      ? { repoName: descriptor.repoName }
      : {}),
  };
}

function hostExecutionFromEnv(
  env: NodeJS.ProcessEnv,
): CanopyHostExecution | undefined {
  const childEnvironment: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (key === '' || key.includes('=') || key.includes('\0')) continue;
    if (value.includes('\0')) continue;
    childEnvironment[key] = value;
  }
  const parsed = CanopyHostExecutionSchema.safeParse({ childEnvironment });
  return parsed.success ? parsed.data : undefined;
}

function toCoreHookRunTarget(request: HookRunRequest): CoreHookRunTarget {
  if (request.target === 'project') {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    return {
      kind: 'project',
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
    };
  }
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.target === 'workspace-root') {
    return {
      kind: 'workspace-root',
      workspaceId: request.workspaceId,
      worktreeId: request.worktreeId,
    };
  }
  validateId(request.repoId, 'repoId');
  return {
    kind: 'workspace-repo',
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    repoId: request.repoId,
  };
}

function errorPayloadOf(error: unknown): {
  readonly kind: string;
  readonly code?: string;
  readonly message: string;
} | null {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    return error.payload;
  }
  return null;
}

/** Stop and plugin-dependency inspection only; hook runs never fall back. */
function logFallback(operation: string, reason: string, code?: string): void {
  logMainProcessWarn(
    `[hook-runs] ${operation} fell back to in-process`,
    code === undefined ? { reason } : { reason, code },
  );
}

function logUnavailable(
  operation: string,
  reason: string,
  code?: string,
): void {
  logMainProcessWarn(
    `[hook-runs] ${operation} unavailable`,
    code === undefined ? { reason } : { reason, code },
  );
}

/**
 * Opens main's hook-runs session for a selected route that fails closed: a
 * latched or unreachable daemon throws `unavailable` (CAN-9913 PR 7.11d).
 */
async function openFailClosedSession(
  operation: string,
  deps: DaemonHookRouteDependencies,
): Promise<DaemonHookRunsClient> {
  if ((deps.latched ?? isDaemonLatched)()) {
    logUnavailable(operation, 'latched');
    throw hookRunsUnavailable();
  }
  try {
    return await (deps.session ?? hookRunsSession)();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_runs', reason);
      logUnavailable(operation, reason);
      throw hookRunsUnavailable();
    }
    throw error;
  }
}

async function cachePathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `rows` (one per plugin, in order), then the same rows again under a
 * differing listed name, which a share names a plugin by (CAN-10032); the
 * extra rows come last so the summary's cap drops them first.
 */
function withListedNameRows<Row extends { readonly name: string }>(
  plugins: readonly {
    readonly name: string;
    readonly provenance?: unknown;
    readonly facets?: unknown;
  }[],
  rows: readonly Row[],
): Row[] {
  const listed = rows.flatMap((row, index) => {
    const plugin = plugins[index];
    const name = plugin === undefined ? '' : listedPluginName(plugin).trim();
    return name.length > 0 && !samePluginName(name, row.name)
      ? [{ ...row, name }]
      : [];
  });
  return [...rows, ...listed].slice(0, 500);
}

async function buildPortableCatalogSummary(
  catalog: Awaited<ReturnType<typeof loadShareablePluginCatalog>>,
): Promise<CoreHookInstalledCatalogSummary> {
  const marketplaces = await Promise.all(
    catalog.marketplaces.slice(0, 200).map(async (marketplace) => ({
      id: marketplace.id,
      ...(marketplace.builtIn === true ? { builtIn: true } : {}),
      sourceUrl: marketplace.sourceUrl,
      plugins: withListedNameRows(
        marketplace.plugins.slice(0, 500),
        await Promise.all(
          marketplace.plugins.slice(0, 500).map(async (plugin) => ({
            name: plugin.name,
            ...(plugin.externalSource !== undefined
              ? { externalSource: Boolean(plugin.externalSource) }
              : {}),
            ...(plugin.cachePath !== undefined
              ? { cacheExists: await cachePathExists(plugin.cachePath) }
              : {}),
            ...(plugin.facets?.codex !== undefined
              ? { hasCodexFacet: true }
              : {}),
            ...(plugin.facets?.codex?.provider === 'codex' &&
            plugin.facets.codex.mode === 'native'
              ? { hasNativeCodexFacet: true }
              : {}),
          })),
        ),
      ),
    })),
  );
  return {
    skills: catalog.skills.slice(0, 1_000).map((skill) => ({
      name: skill.name,
      sourceId: skill.sourceId,
      ...(skill.shareableSource
        ? { shareableSource: skill.shareableSource }
        : {}),
    })),
    marketplaces,
  };
}

function forwardStreamEvent(
  event: CoreHookRunEvent,
  callbacks: DaemonHookRunCallbacks,
): void {
  const hook = toHostHookDescriptor(event.hook);
  if (!hook) return;
  if (event.kind === 'started') {
    callbacks.onStarted?.(hook, event.runId);
    return;
  }
  if (event.kind === 'output') {
    callbacks.onOutput?.(
      hook,
      event.lines,
      event.runId,
      event.activeActionIndex,
    );
    return;
  }
  // Matches `createHookCompleteEvent`, which intentionally strips `output` on
  // successful runs while keeping a bounded failure summary on failed runs.
  callbacks.onComplete?.(hook, event.result, event.runId);
}

export interface DaemonHookRouteDependencies {
  readonly select?: () => boolean;
  /** Whether the daemon is latched unreachable; defaults to main's daemon health. */
  readonly latched?: () => boolean;
  readonly session?: () => Promise<DaemonHookRunsClient>;
  readonly readTimeoutSeconds?: () => Promise<number | null>;
  readonly buildEnv?: (
    projectId: string,
    worktreeId: string,
  ) => NodeJS.ProcessEnv;
  readonly assertGates?: (projectId: string, worktreeId: string) => void;
  readonly loadCatalogSummary?: () => Promise<CoreHookInstalledCatalogSummary>;
  readonly projectOwner?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<InitiatedWorkHookOriginContext['projectOwner']>;
  readonly manualRunOptions?: (
    request: HookRunRequest,
    getWindow: RunHookOptions['getWindow'],
  ) => Promise<RunHookOptions | null>;
}

/**
 * `hook:run` routed to `core-daemon` (`core.initiatedWork.hookRun.start` +
 * `core.initiatedWork.hookRun.events`), the only host that runs hooks and
 * writes their logs (CAN-9909). Every refusal fails closed.
 */
export async function runHookInDaemon(
  request: HookRunRequest,
  _caller: CanopyCallerDescriptor,
  callbacks: DaemonHookRunCallbacks,
  deps: DaemonHookRouteDependencies = {},
): Promise<HookRunResponse> {
  ensureDaemonHookRunBindings();
  const select = deps.select ?? selectDaemonHookRuns;
  if (!select()) throw hookRunRefused('hookRun', 'host_unselected');
  // DEBT(R1, CAN-9913): main forwards every caller its dispatcher already
  // admitted (window, Remote Control, relay, agent action, wire) on its own
  // proven-peer session; the daemon does not see the original caller.
  if (isHooksHeldForShutdown()) {
    return {
      success: false,
      stopped: true,
      exitCode: null,
      output: 'The app is shutting down.',
      timedOut: false,
      durationMs: 0,
    };
  }

  const target = toCoreHookRunTarget(request);
  const projectId = target.workspaceId;
  assertWritableScope(projectId);
  if (deps.assertGates) {
    deps.assertGates(projectId, target.worktreeId);
  } else {
    assertNotSplitLocked(projectId, target.worktreeId, 'running a hook');
    assertWorkspaceTargetRuntimeStartAllowed(projectId, target.worktreeId);
  }

  const session = await openFailClosedSession('hookRun', deps);

  if (
    !session.manifest.has('operations', 'core.initiatedWork.hookRun.start') ||
    !session.manifest.has('streams', 'core.initiatedWork.hookRun.events')
  ) {
    // Older daemon or unproven peer (R5, Ruling 9812): no in-process run.
    throw hookRunRefused('hookRun', 'capability_unavailable');
  }

  const runId = randomUUID();
  const hookKey = buildHookKeyForTarget(target, request.triggerName);
  const queueController = new AbortController();
  const trackedRun: TrackedDaemonHookRun = {
    runId,
    projectId,
    worktreeId: target.worktreeId,
    ...(target.kind === 'workspace-repo' ? { repoId: target.repoId } : {}),
    hookKey,
    abortQueued: (): void => queueController.abort(),
  };
  activeDaemonHookRuns.set(runId, trackedRun);
  notifyExternalActiveHookRunsChanged();

  type SerializedOutcome = {
    readonly kind: 'done';
    readonly response: HookRunResponse;
  };

  let outcome: SerializedOutcome;
  try {
    outcome = await serializeHookTargetExecution(
      {
        projectId,
        worktreeId: target.worktreeId,
        target: target.kind,
        ...(target.kind === 'workspace-repo' ? { repoId: target.repoId } : {}),
      },
      async (): Promise<SerializedOutcome> => {
        if (queueController.signal.aborted) {
          return {
            kind: 'done',
            response: {
              success: false,
              stopped: true,
              exitCode: null,
              output: 'Hook run cancelled before start.',
              timedOut: false,
              durationMs: 0,
            },
          };
        }

        let closeHandle: (() => void) | null = null;
        let unsubscribe: (() => void) | null = null;
        let streamClosed: Promise<void> = Promise.resolve();
        let resolveStreamClosed: (() => void) | null = null;

        try {
          const streamHandle = await session.openStream(
            'core.initiatedWork.hookRun.events',
            {
              workspaceId: projectId,
              worktreeId: target.worktreeId,
              runId,
            },
          );
          closeHandle = (): void => streamHandle.close();
          streamClosed = new Promise<void>((resolve) => {
            resolveStreamClosed = resolve;
          });
          let lateStopDispatched = false;
          const dispatchLateStop = (): void => {
            if (lateStopDispatched || session.signal.aborted) return;
            lateStopDispatched = true;
            void session
              .instruction(
                'core.initiatedWork.hookRun.stop',
                {
                  workspaceId: projectId,
                  worktreeId: target.worktreeId,
                  hookKey,
                  _meta: { idempotencyKey: randomUUID() },
                },
                { signal: session.signal },
              )
              .catch(() => undefined);
          };
          unsubscribe = streamHandle.onFrame((frame) => {
            if (frame.kind === 'end') {
              resolveStreamClosed?.();
              return;
            }
            if (
              frame.item.kind === 'started' &&
              queueController.signal.aborted
            ) {
              dispatchLateStop();
            }
            forwardStreamEvent(frame.item, callbacks);
            if (frame.item.kind === 'complete') {
              resolveStreamClosed?.();
            }
          });
        } catch (error) {
          // Nothing has been sent yet: an unreachable daemon or a lapsed
          // lease fails closed, and the same request can be retried.
          const reason = daemonUnreachableReason(error);
          if (reason !== null) {
            getElectronDaemonHealth().noteFallback('hook_runs', reason);
            logUnavailable('hookRun', reason);
            throw hookRunsUnavailable();
          }
          const payload = errorPayloadOf(error);
          if (payload?.kind === 'not_found') {
            logUnavailable('hookRun', payload.kind, payload.code);
            throw hookRunsUnavailable();
          }
          if (payload?.kind === 'capability_unavailable') {
            throw hookRunRefused('hookRun', payload.kind, payload.code);
          }
          throw error instanceof CanopyClientError
            ? new CanopyOperationError(error.payload, error)
            : error;
        }

        const closeStream = (): void => {
          unsubscribe?.();
          unsubscribe = null;
          closeHandle?.();
          closeHandle = null;
          resolveStreamClosed?.();
        };

        try {
          const timeoutSeconds = deps.readTimeoutSeconds
            ? await deps.readTimeoutSeconds()
            : (await readPreferencesFile()).scriptTimeoutMinutes * 60;
          const baseEnv = deps.buildEnv
            ? deps.buildEnv(projectId, target.worktreeId)
            : buildWorktreeDataEnv(projectId, target.worktreeId, undefined, {
                runtime: 'canopy',
              });
          const execution = hostExecutionFromEnv(baseEnv);

          if (queueController.signal.aborted || isHooksHeldForShutdown()) {
            return {
              kind: 'done',
              response: {
                success: false,
                stopped: true,
                exitCode: null,
                output: isHooksHeldForShutdown()
                  ? 'The app is shutting down.'
                  : 'Hook run cancelled before start.',
                timedOut: false,
                durationMs: 0,
              },
            };
          }

          let inFlightStopDispatched = false;
          const sendInFlightStop = (): void => {
            if (inFlightStopDispatched || session.signal.aborted) return;
            inFlightStopDispatched = true;
            void session
              .instruction(
                'core.initiatedWork.hookRun.stop',
                {
                  workspaceId: projectId,
                  worktreeId: target.worktreeId,
                  hookKey,
                  _meta: { idempotencyKey: randomUUID() },
                },
                { signal: session.signal },
              )
              .catch(() => undefined);
          };
          queueController.signal.addEventListener('abort', sendInFlightStop, {
            once: true,
          });
          // CAN-9913 H1b: a daemon that records manual runs launches their
          // chats and workflows through main; an older one never sees this.
          const projectOwner =
            (session.manifest.schemaRevisions?.get(
              'core.initiatedWork.hookRun.start',
            ) ?? 1) >= CORE_HOOK_RUN_MANUAL_FIRING_REVISION
              ? await (deps.projectOwner ?? savedProjectOwner)(
                  projectId,
                  target.worktreeId,
                ).catch(() => undefined)
              : undefined;
          if (projectOwner) {
            const read = deps.manualRunOptions ?? manualRunOptions;
            const getWindow = callbacks.getWindow ?? ((): null => null);
            // Read as the daemon plans it; a terminal ask reads it again (H2b).
            const options = read(request, getWindow).catch(() => null);
            manualDaemonRuns.set(runId, {
              signal: queueController.signal,
              launched: new Map(),
              answers: new Map(),
              ended: new AbortController(),
              options: () => options,
              read: () => read(request, getWindow),
            });
          }
          let response: CoreHookRunStartResult;
          try {
            response = await session.instruction(
              'core.initiatedWork.hookRun.start',
              {
                runId,
                target,
                triggerName: request.triggerName,
                timeoutSeconds,
                ...(projectOwner && {
                  firing: { invocation: 'manual', projectOwner },
                }),
                _meta: { idempotencyKey: randomUUID() },
              },
              {
                signal: session.signal,
                ...(execution ? { execution } : {}),
              },
            );
          } finally {
            queueController.signal.removeEventListener(
              'abort',
              sendInFlightStop,
            );
          }

          // Give the event stream a brief window to deliver its final `complete` frame
          // when a run executed (runId !== null) before closing the stream handle.
          if (response.runId !== null) {
            const deadline = AbortSignal.timeout(250);
            await Promise.race([
              streamClosed,
              new Promise<void>((resolve) => {
                if (deadline.aborted) {
                  resolve();
                  return;
                }
                deadline.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              }),
            ]);
          }
          return { kind: 'done', response: response.result };
        } catch (error) {
          const payload = errorPayloadOf(error);
          // Refused before any log or process by a daemon without manual
          // firings or with no owner that launches `hookAction` steps
          // (revision 3 for a terminal): the refusal stands; main never runs
          // the hook itself (CAN-9909).
          if (
            payload?.code === 'core.initiatedWork.hookRun.hostActionRequired'
          ) {
            logUnavailable('hookRun', 'host_action_required', payload.code);
            throw error instanceof CanopyClientError
              ? new CanopyOperationError(error.payload, error)
              : error;
          }
          if (payload?.code === 'core.initiatedWork.hookRun.noActivePr') {
            throw new RemoteControlServiceError(
              'execution_failed',
              payload.message,
            );
          }
          if (payload?.code === 'core.initiatedWork.hookRun.notFound') {
            throw new RemoteControlServiceError('not_found', payload.message);
          }
          if (session.signal.aborted && !owner.signal.aborted) {
            recordUncertainDaemonHookScope({
              projectId,
              worktreeId: target.worktreeId,
              ...(target.kind === 'workspace-repo'
                ? { repoId: target.repoId }
                : {}),
            });
            throw hookRunOutcomeUnknown();
          }
          if (daemonUnreachableReason(error) !== null) {
            recordUncertainDaemonHookScope({
              projectId,
              worktreeId: target.worktreeId,
              ...(target.kind === 'workspace-repo'
                ? { repoId: target.repoId }
                : {}),
            });
          }
          throw error instanceof CanopyClientError
            ? new CanopyOperationError(error.payload, error)
            : error;
        } finally {
          closeStream();
          // A terminal it launched exits before the target turn is let go.
          await endTerminals(manualDaemonRuns.get(runId));
        }
      },
    );
  } finally {
    manualDaemonRuns.delete(runId);
    activeDaemonHookRuns.delete(runId);
    notifyExternalActiveHookRunsChanged();
  }

  return outcome.response;
}

/** A hook with no actions does nothing and records no run. */
const NO_ACTION_FIRING: HookRunResponse = {
  success: true,
  stopped: false,
  exitCode: 0,
  output: '',
  timedOut: false,
  durationMs: 0,
};

interface DaemonFiring {
  readonly options: RunHookOptions;
  readonly control: InitiatedWorkRunControl;
  /** The run id main gave it; an ask for another is not this run. */
  readonly runId: string;
  /** A manual run's hook, read again (H2b). */
  readonly read?: () => Promise<RunHookOptions | null>;
  /** Its terminals by action index, each launched once (CAN-9913 H2b). */
  readonly launched: Map<number, Promise<unknown>>;
  /** Other actions' answers, reserved before launch, kept to the end (H3a). */
  readonly answers: Map<number, Promise<CoreHookQueueHostAnswer>>;
  /** Aborted once the run is over: its terminals stop. */
  readonly ended: AbortController;
}
type Terminals = Pick<DaemonFiring, 'launched' | 'ended' | 'answers'>;

/** Stops a run's terminals and waits for them to exit before it lets go. */
async function endTerminals(run?: Terminals): Promise<void> {
  run?.ended.abort();
  await Promise.allSettled([...(run?.launched.values() ?? [])]);
}

/** Firings running on the daemon, by run operation, for its `hookAction` asks. */
const daemonFirings = new Map<string, DaemonFiring>();

/**
 * Manual runs sent with a manual firing, by the run id main gave them
 * (CAN-9913 H1b). The daemon records their run operation; the first ask
 * binds it, and the hook is read as the in-process run reads it.
 */
const manualDaemonRuns = new Map<
  string,
  Terminals & {
    readonly signal: AbortSignal;
    readonly options: () => Promise<RunHookOptions | null>;
    readonly read: () => Promise<RunHookOptions | null>;
    operationId?: string;
  }
>();

async function savedProjectOwner(
  projectId: string,
  worktreeId: string,
): Promise<InitiatedWorkHookOriginContext['projectOwner']> {
  const { resolveHookProjectOwner } =
    await import('../lib/hook-initiated-work');
  return resolveHookProjectOwner(projectId, worktreeId);
}

async function manualRunOptions(
  request: HookRunRequest,
  getWindow: RunHookOptions['getWindow'],
): Promise<RunHookOptions | null> {
  const { manualHookRunOptions } = await import('../services/hooks-service');
  return manualHookRunOptions(request, getWindow);
}

async function manualDaemonFiring(
  request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
): Promise<DaemonFiring | undefined> {
  const run = manualDaemonRuns.get(request.runId);
  if (
    !run ||
    (run.operationId ?? request.runOperationId) !== request.runOperationId
  )
    return undefined;
  run.operationId = request.runOperationId;
  const options = await run.options().catch(() => null);
  if (!options) return undefined;
  return {
    options,
    control: {
      operationId: request.runOperationId,
      signal: run.signal,
      recordGate: (): void => undefined,
      recordArtifact: (): void => undefined,
    },
    runId: request.runId,
    launched: run.launched,
    answers: run.answers,
    ended: run.ended,
    read: run.read,
  };
}

/**
 * Launches the chat, workflow (CAN-9913 H1) or interactive terminal (H2b,
 * with `terminal`) the daemon asks for, only for a firing this process is
 * running on the daemon, only the action its own hook holds at that index,
 * and each action once: an ask again for a launched one gets its answer.
 */
export async function answerDaemonHookAction(
  request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  terminal?: DaemonHookTerminal,
): Promise<CoreHookQueueHostAnswer> {
  const firing =
    daemonFirings.get(request.runOperationId) ??
    (await manualDaemonFiring(request));
  const action = firing?.options.hook.actions[request.actionIndex];
  const kind =
    action?.type === 'command' && action.interactive === true
      ? 'terminal'
      : action?.type;
  // Only the action the daemon planned launches (H3a), and a manual terminal
  // only while its hook still holds it (H2b).
  const expected = request.action ? request : action && planHookAction(action);
  const read = kind === 'terminal' ? firing?.read : undefined;
  const now = await read?.().catch(() => null);
  if (
    (request.action && !isPlannedHookAction(action, request)) ||
    (read &&
      !isPlannedHookAction(now?.hook.actions[request.actionIndex], expected)) ||
    !firing ||
    kind !== request.kind ||
    (kind === 'terminal') !== (terminal !== undefined) ||
    firing.launched.has(request.actionIndex) ||
    firing.runId !== request.runId ||
    firing.options.hook.hookKey !== request.hookKey ||
    firing.options.projectId !== request.scope.workspaceId ||
    firing.options.worktreeId !== request.scope.worktreeId
  )
    return {
      status: 'invalidated',
      message: 'This hook run is not running in this app.',
    };
  const answered = firing.answers.get(request.actionIndex);
  if (answered) return answered;
  if (firing.control.signal.aborted || firing.ended.signal.aborted)
    return { status: 'invalidated', message: 'Hook run cancelled.' };
  // Reserved before it launches, with no wait in between (H3a).
  const answer = launchAnswer(request, firing, terminal);
  if (!terminal) firing.answers.set(request.actionIndex, answer);
  return answer;
}

async function launchAnswer(
  request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  firing: DaemonFiring,
  terminal?: DaemonHookTerminal,
): Promise<CoreHookQueueHostAnswer> {
  try {
    const launch = launchDaemonHookAction(
      firing.options,
      firing.control,
      request.actionIndex,
      terminal && {
        ...terminal,
        signal: AbortSignal.any([
          terminal.signal,
          firing.control.signal,
          firing.ended.signal,
        ]),
      },
    );
    if (terminal)
      firing.launched.set(
        request.actionIndex,
        launch.catch(() => undefined),
      );
    const { response, lines } = await launch;
    const { success, exitCode, timedOut, durationMs, output } = response;
    return {
      status: 'finished',
      result: {
        success,
        exitCode,
        timedOut,
        durationMs,
        ...(terminal && { output: output.slice(-262_144) }),
      },
      lines: lines.map((line) => line.slice(0, 1_024)).slice(0, 32),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'finished',
      result: { success: false, exitCode: 1, timedOut: false, durationMs: 0 },
      lines: [message.slice(0, 1_024) || 'The hook action failed.'],
    };
  }
}

function firedHookTarget(options: RunHookOptions): CoreHookRunTarget {
  const { projectId: workspaceId, worktreeId, hook } = options;
  if (hook.target === 'workspace-repo' && hook.repoId !== undefined)
    return {
      kind: 'workspace-repo',
      workspaceId,
      worktreeId,
      repoId: hook.repoId,
    };
  if (hook.target === 'workspace-repo')
    throw new Error('A workspace repository hook names no repository.');
  return { kind: hook.target, workspaceId, worktreeId };
}

/**
 * The firing's timeout as `hookRun.start` takes it: whole seconds within the
 * protocol's bounds. A preference outside them is clamped rather than run in
 * process (CAN-9909); a value that isn't a number uses the daemon default.
 */
function firedHookTimeout(
  timeoutSeconds: number | null | undefined,
): number | null | undefined {
  if (timeoutSeconds === undefined || timeoutSeconds === null)
    return timeoutSeconds;
  if (!Number.isFinite(timeoutSeconds)) return undefined;
  return Math.min(
    CORE_HOOK_RUN_TIMEOUT_MAX_SECONDS,
    Math.max(1, Math.round(timeoutSeconds)),
  );
}

function cancelledFiring(message: string): HookRunResponse {
  return {
    success: false,
    stopped: true,
    exitCode: null,
    output: message,
    timedOut: false,
    durationMs: 0,
  };
}

/**
 * Runs an automatic firing main's engine already admitted on `core-daemon`
 * (CAN-9909 H1), inside the target turn main holds. Main keeps the gates,
 * dedup and the run's operation; the daemon writes the run log under that
 * operation and asks main to launch its chats and workflows (CAN-9913 H1)
 * and its interactive terminals (H2b).
 *
 * Failure contract (as manual runs, CAN-9913 PR 7.11d; CAN-9909): core-daemon
 * is the only host that runs a hook and writes its log, so a firing it can't
 * take (unselected host, older daemon, unproven peer, unrepresentable
 * environment, `hostActionRequired`, latched or unreachable daemon) fails
 * closed before anything is sent, and nothing runs in process. A connection
 * lost after `hookRun.start` was sent fails the run as outcome unknown, never
 * re-run. A hook with no actions does nothing and records no run.
 */
export async function runFiredHookInDaemon(
  options: RunHookOptions,
  control: InitiatedWorkRunControl,
  deps: DaemonHookRouteDependencies = {},
): Promise<HookRunResponse> {
  const select = deps.select ?? selectDaemonHookRuns;
  if (!select()) throw hookRunRefused('hookFire', 'host_unselected');
  if (options.hook.actions.length === 0) return NO_ACTION_FIRING;
  const timeoutSeconds = firedHookTimeout(options.timeoutSeconds);
  const target = firedHookTarget(options);
  const { projectId, worktreeId, hook } = options;

  const session = await openFailClosedSession('hookFire', deps);
  if (
    !session.manifest.has('operations', 'core.initiatedWork.hookRun.start') ||
    !session.manifest.has('streams', 'core.initiatedWork.hookRun.events') ||
    (session.manifest.schemaRevisions?.get(
      'core.initiatedWork.hookRun.start',
    ) ?? 1) < CORE_HOOK_RUN_FIRING_REVISION
  ) {
    // Older daemon or unproven peer (R5, Ruling 9812): no in-process run.
    throw hookRunRefused('hookFire', 'capability_unavailable');
  }
  const execution = hostExecutionFromEnv(
    deps.buildEnv
      ? { ...deps.buildEnv(projectId, worktreeId), ...options.env }
      : buildWorktreeDataEnv(projectId, worktreeId, options.env, {
          runtime: 'canopy',
        }),
  );
  if (!execution) {
    throw hookRunRefused('hookFire', 'environment_unrepresentable');
  }
  if (control.signal.aborted)
    return cancelledFiring('Hook run cancelled before start.');
  // A firing the engine started before the shutdown hold may reach here
  // afterwards (from the shared target queue, or across the session open)
  // without being cancelled: start nothing new on the daemon, as manual runs.
  if (isHooksHeldForShutdown())
    return cancelledFiring('The app is shutting down.');

  const runId = randomUUID();
  const ref: HookRunLogRef = { projectId, worktreeId, hook, runId };
  const stopController = new AbortController();
  const abortStop = (): void => stopController.abort();
  control.signal.addEventListener('abort', abortStop, { once: true });
  activeDaemonHookRuns.set(runId, {
    runId,
    projectId,
    worktreeId,
    ...(target.kind === 'workspace-repo' ? { repoId: target.repoId } : {}),
    hookKey: hook.hookKey,
    abortQueued: abortStop,
  });
  notifyExternalActiveHookRunsChanged();
  const firing: DaemonFiring = {
    options,
    control,
    runId,
    launched: new Map(),
    answers: new Map(),
    ended: new AbortController(),
  };
  daemonFirings.set(control.operationId, firing);

  let startSent = false;
  let started = false;
  const markStarted = (): void => {
    if (started) return;
    started = true;
    control.recordArtifact({ kind: 'runLog', id: runId });
    options.onStarted?.(hook, ref);
  };
  const sendStop = (): void => {
    if (!startSent || session.signal.aborted) return;
    void session
      .instruction(
        'core.initiatedWork.hookRun.stop',
        {
          workspaceId: projectId,
          worktreeId,
          hookKey: hook.hookKey,
          _meta: { idempotencyKey: randomUUID() },
        },
        { signal: session.signal },
      )
      .catch(() => undefined);
  };
  stopController.signal.addEventListener('abort', sendStop, { once: true });

  let closeStream = (): void => undefined;
  let resolveStreamClosed = (): void => undefined;
  const streamClosed = new Promise<void>((resolve) => {
    resolveStreamClosed = resolve;
  });
  try {
    try {
      const handle = await session.openStream(
        'core.initiatedWork.hookRun.events',
        { workspaceId: projectId, worktreeId, runId },
      );
      const unsubscribe = handle.onFrame((frame) => {
        if (frame.kind === 'end') {
          resolveStreamClosed();
          return;
        }
        const event = frame.item;
        if (event.kind === 'started') markStarted();
        else if (event.kind === 'output')
          options.onOutput?.(hook, event.lines, ref, event.activeActionIndex);
        else resolveStreamClosed();
      });
      closeStream = (): void => {
        unsubscribe();
        handle.close();
        resolveStreamClosed();
      };
    } catch (error) {
      // Nothing has been sent yet.
      const reason = daemonUnreachableReason(error);
      const payload = errorPayloadOf(error);
      if (reason !== null || payload?.kind === 'not_found') {
        if (reason !== null)
          getElectronDaemonHealth().noteFallback('hook_runs', reason);
        logUnavailable('hookFire', reason ?? 'not_found', payload?.code);
        throw hookRunsUnavailable();
      }
      if (payload?.kind === 'capability_unavailable') {
        throw hookRunRefused('hookFire', payload.kind, payload.code);
      }
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }

    if (stopController.signal.aborted)
      return cancelledFiring('Hook run cancelled before start.');
    let response: CoreHookRunStartResult;
    try {
      startSent = true;
      response = await session.instruction(
        'core.initiatedWork.hookRun.start',
        {
          runId,
          target,
          triggerName: hook.triggerName,
          ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
          firing: {
            invocation: 'automatic',
            operationId: control.operationId,
            pullRequest: options.currentSnapshot !== undefined,
          },
          // The run records the command gate the daemon ran (H3a).
          ...((session.manifest.schemaRevisions?.get(
            'core.initiatedWork.hookRun.start',
          ) ?? 1) >= CORE_HOOK_RUN_GATE_OUTCOME_REVISION && {
            gateOutcome: true,
          }),
          _meta: { idempotencyKey: randomUUID() },
        },
        { signal: session.signal, execution },
      );
    } catch (error) {
      const payload = errorPayloadOf(error);
      if (payload?.code === 'core.initiatedWork.hookRun.hostActionRequired') {
        // Refused before any log or process (an older daemon, or no owner
        // that launches `hookAction` steps): the refusal stands, and main
        // never runs the hook itself (CAN-9909).
        logUnavailable('hookFire', 'host_action_required', payload.code);
        throw error instanceof CanopyClientError
          ? new CanopyOperationError(error.payload, error)
          : error;
      }
      if (
        (session.signal.aborted && !owner.signal.aborted) ||
        daemonUnreachableReason(error) !== null
      ) {
        recordUncertainDaemonHookScope({
          projectId,
          worktreeId,
          ...(target.kind === 'workspace-repo'
            ? { repoId: target.repoId }
            : {}),
        });
        if (started)
          options.onComplete?.(
            hook,
            {
              success: false,
              stopped: false,
              exitCode: null,
              output: hookRunOutcomeUnknown().message,
              timedOut: false,
              durationMs: 0,
            },
            ref,
          );
        throw hookRunOutcomeUnknown();
      }
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    if (response.runId === null) return response.result;
    markStarted();
    const { gate } = response;
    if (gate)
      control.recordGate('commandGate', gate.decision, {
        actionIndex: gate.actionIndex,
        ...(gate.message !== undefined && { message: gate.message }),
      });
    // A brief window for the stream's last output before it closes.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      streamClosed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 250);
      }),
    ]);
    clearTimeout(timer);
    options.onComplete?.(hook, response.result, ref);
    return response.result;
  } finally {
    closeStream();
    control.signal.removeEventListener('abort', abortStop);
    daemonFirings.delete(control.operationId);
    await endTerminals(firing);
    activeDaemonHookRuns.delete(runId);
    notifyExternalActiveHookRunsChanged();
  }
}

/**
 * Cancels and awaits any daemon-hosted hook runs for a worktree or repository
 * target during worktree close, Split PR, or repository removal.
 */
export async function stopWorktreeHooksInDaemon(
  args: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly repoId?: string;
  },
  deps: DaemonHookRouteDependencies = {},
): Promise<void> {
  ensureDaemonHookRunBindings();
  const matched = abortQueuedDaemonRuns(
    (run) =>
      run.projectId === args.projectId &&
      run.worktreeId === args.worktreeId &&
      (args.repoId === undefined || run.repoId === args.repoId),
  );
  const hasUncertain = hasUncertainDaemonHookScope(args);
  const select = deps.select ?? selectDaemonHookRuns;
  if (
    !select() ||
    (deps.latched ?? isDaemonLatched)() ||
    (!matched && !hasUncertain && !deps.session)
  ) {
    return;
  }
  let session: DaemonHookRunsClient;
  try {
    session = await (deps.session ?? hookRunsSession)();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      logFallback('hookTeardownStop', reason);
      return;
    }
    logMainProcessWarn('[hook-runs] hookTeardownStop failed to connect', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (!session.manifest.has('operations', 'core.initiatedWork.hookRun.stop')) {
    return;
  }
  try {
    await session.instruction(
      'core.initiatedWork.hookRun.stop',
      {
        workspaceId: args.projectId,
        worktreeId: args.worktreeId,
        ...(args.repoId !== undefined ? { repoId: args.repoId } : {}),
        _meta: { idempotencyKey: randomUUID() },
      },
      { signal: session.signal },
    );
    clearUncertainDaemonHookScopes(args);
  } catch (error) {
    logMainProcessWarn('[hook-runs] hookTeardownStop failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Cancels all active daemon-hosted hook runs tracked by this main process. */
export async function stopAllDaemonHooks(
  deps: DaemonHookRouteDependencies = {},
): Promise<void> {
  ensureDaemonHookRunBindings();
  const scopes = new Map<string, { projectId: string; worktreeId: string }>();
  for (const run of activeDaemonHookRuns.values()) {
    run.abortQueued();
    scopes.set(`${run.projectId}\0${run.worktreeId}`, {
      projectId: run.projectId,
      worktreeId: run.worktreeId,
    });
  }
  for (const scope of uncertainDaemonHookScopes.values()) {
    scopes.set(`${scope.projectId}\0${scope.worktreeId}`, {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
  }
  if (scopes.size === 0) return;
  await Promise.all(
    Array.from(scopes.values(), (scope) =>
      stopWorktreeHooksInDaemon(scope, deps),
    ),
  );
}

/**
 * `hook:stop` routed to `core-daemon` (`core.initiatedWork.hookRun.stop`).
 * Cancels both daemon-hosted and in-process Electron runs concurrently so a
 * queued automatic hook cannot start after Stop releases the shared queue.
 * A daemon outage still cancels in-process runs, then fails as `unavailable`.
 */
export async function stopHookInDaemon(
  request: HookStopRequest,
  _caller: CanopyCallerDescriptor,
  inProcess: () => Promise<HookRunResponse | null>,
  deps: DaemonHookRouteDependencies = {},
): Promise<HookRunResponse | null> {
  ensureDaemonHookRunBindings();
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');

  abortQueuedDaemonRuns(
    (run) =>
      run.projectId === request.projectId &&
      run.worktreeId === request.worktreeId &&
      run.hookKey === request.hookKey,
  );

  const select = deps.select ?? selectDaemonHookRuns;
  if (!select()) return inProcess();
  // DEBT(R1, CAN-9913): every caller main admitted stops on the daemon too, on
  // main's own proven-peer session. In-process runs (hostActionRequired, R5)
  // are always cancelled as well. On an outage they are cancelled first, then
  // Stop fails as unavailable: no run is left unstoppable.
  const stopInProcessThenFail = async (reason: string): Promise<never> => {
    await inProcess();
    logUnavailable('hookStop', reason);
    throw hookRunsUnavailable();
  };
  if ((deps.latched ?? isDaemonLatched)()) {
    return stopInProcessThenFail('latched');
  }

  let session: DaemonHookRunsClient;
  try {
    session = await (deps.session ?? hookRunsSession)();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_runs', reason);
      return stopInProcessThenFail(reason);
    }
    throw error;
  }

  if (!session.manifest.has('operations', 'core.initiatedWork.hookRun.stop')) {
    // R5 host selection (Ruling 9812): older daemon or unproven peer.
    logFallback('hookStop', 'capability_unavailable');
    return inProcess();
  }

  // Request cancellation on BOTH hosts before awaiting either so stopping a
  // daemon run cannot release the shared target queue to a queued Electron run.
  const [daemonSettled, inProcessSettled] = await Promise.allSettled([
    session.instruction(
      'core.initiatedWork.hookRun.stop',
      {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        hookKey: request.hookKey,
        _meta: { idempotencyKey: randomUUID() },
      },
      { signal: session.signal },
    ),
    inProcess(),
  ]);

  let daemonResult: HookRunResponse | null = null;
  let daemonError: Error | null = null;
  if (daemonSettled.status === 'fulfilled') {
    daemonResult = daemonSettled.value.result;
  } else {
    const error: unknown = daemonSettled.reason;
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_runs', reason);
      logUnavailable('hookStop', reason);
      daemonError = hookRunsUnavailable();
    } else {
      const payload = errorPayloadOf(error);
      if (
        payload?.kind === 'capability_unavailable' ||
        payload?.kind === 'not_found'
      ) {
        logFallback('hookStop', payload.kind, payload.code);
      } else {
        daemonError =
          error instanceof CanopyClientError
            ? new CanopyOperationError(error.payload, error)
            : error instanceof Error
              ? error
              : new Error(String(error));
      }
    }
  }

  if (daemonError !== null) {
    throw daemonError;
  }
  if (inProcessSettled.status === 'rejected') {
    const reason: unknown = inProcessSettled.reason;
    throw reason instanceof Error ? reason : new Error(String(reason));
  }
  return daemonResult ?? inProcessSettled.value;
}

/**
 * Opens main's session for a hook run read. Every read fails closed: core-daemon
 * owns `hook_invocations` (CAN-9909) and main never reads the store itself.
 */
async function openHookRunReadSession(
  operation: string,
  name:
    | 'core.initiatedWork.hookRun.list'
    | 'core.initiatedWork.hookRun.history',
  deps: DaemonHookRouteDependencies,
): Promise<DaemonHookRunsClient> {
  const select = deps.select ?? selectDaemonHookRuns;
  if (!select()) throw hookRunRefused(operation, 'host_unselected');
  // DEBT(R1, CAN-9913): every caller main admitted reads from the daemon on
  // main's own proven-peer session; an outage fails closed for all of them.
  const session = await openFailClosedSession(operation, deps);
  if (!session.manifest.has('operations', name)) {
    // Older daemon or unproven peer (R5, Ruling 9812): no read from disk.
    throw hookRunRefused(operation, 'capability_unavailable');
  }
  return session;
}

/** A failed hook run read: an outage or a refusal, never a read from disk. */
function hookRunReadFailure(operation: string, error: unknown): unknown {
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('hook_runs', reason);
    return hookRunRefused(operation, reason);
  }
  const payload = errorPayloadOf(error);
  if (
    payload?.kind === 'not_found' ||
    payload?.kind === 'capability_unavailable'
  ) {
    return hookRunRefused(operation, payload.kind, payload.code);
  }
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function toHostHookRunSnapshot(
  operation: string,
  run: CoreHookRunSnapshot,
): HookRunSnapshot | null {
  const hook = toHostHookDescriptor(run.hook);
  if (!hook) {
    // A run of an action this build can't show stays out of its list.
    logUnavailable(operation, 'normalizer_mismatch');
    return null;
  }
  return {
    projectId: run.projectId,
    worktreeId: run.worktreeId,
    hook,
    status: run.status,
    outputLines: run.outputLines,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    startedAt: run.startedAt,
    ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
    ...(run.activeActionIndex !== undefined
      ? { activeActionIndex: run.activeActionIndex }
      : {}),
  };
}

/**
 * `hook:load-worktree-runs` routed to `core-daemon`
 * (`core.initiatedWork.hookRun.list`). Pure read; fails closed on an outage,
 * an older daemon or an unselected host, and never reads the run logs from
 * disk (CAN-9909).
 */
export async function loadWorktreeHookRunsInDaemon(
  request: LoadWorktreeHookRunsRequest,
  _caller: CanopyCallerDescriptor,
  deps: DaemonHookRouteDependencies = {},
): Promise<HookRunSnapshot[]> {
  ensureDaemonHookRunBindings();
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const operation = 'hookLoadWorktreeRuns';
  const session = await openHookRunReadSession(
    operation,
    'core.initiatedWork.hookRun.list',
    deps,
  );
  let runs: readonly CoreHookRunSnapshot[];
  try {
    ({ runs } = await session.query('core.initiatedWork.hookRun.list', {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      ...(request.maxLines !== undefined ? { maxLines: request.maxLines } : {}),
    }));
  } catch (error) {
    throw hookRunReadFailure(operation, error);
  }
  return runs.flatMap((run) => toHostHookRunSnapshot(operation, run) ?? []);
}

/** One kept hook run, as main's readers use it (CAN-9909). */
export interface HookRunHistoryRecord extends HookRunSnapshot {
  readonly runId: string;
  readonly invocation: 'automatic' | 'manual';
  readonly operationId?: string;
  readonly stoppedBy?: 'commandGate';
}

/**
 * Kept hook runs of a worktree from `core-daemon`
 * (`core.initiatedWork.hookRun.history`), the only reader of the
 * `hook_invocations` store (CAN-9909): Remote Control's run list and tails,
 * restart recovery's run lookup and the feedback bundle read here. `runId`
 * reads one run and `operationId` the run started under that operation.
 * Fails closed on an outage, an older daemon or an unselected host.
 */
export async function readHookRunHistoryInDaemon(
  request: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly runId?: string;
    readonly operationId?: string;
    readonly maxLines?: number;
  },
  deps: DaemonHookRouteDependencies = {},
): Promise<HookRunHistoryRecord[]> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.runId !== undefined) validateId(request.runId, 'runId');
  const operation = 'hookRunHistory';
  const session = await openHookRunReadSession(
    operation,
    'core.initiatedWork.hookRun.history',
    deps,
  );
  let runs: readonly CoreHookRunRecord[];
  try {
    ({ runs } = await session.query('core.initiatedWork.hookRun.history', {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      ...(request.runId !== undefined ? { runId: request.runId } : {}),
      ...(request.operationId !== undefined
        ? { operationId: request.operationId }
        : {}),
      ...(request.maxLines !== undefined ? { maxLines: request.maxLines } : {}),
    }));
  } catch (error) {
    throw hookRunReadFailure(operation, error);
  }
  return runs.flatMap((run): HookRunHistoryRecord[] => {
    const snapshot = toHostHookRunSnapshot(operation, run);
    if (!snapshot) return [];
    return [
      {
        ...snapshot,
        runId: run.runId,
        invocation: run.invocation,
        ...(run.operationId !== undefined
          ? { operationId: run.operationId }
          : {}),
        ...(run.stoppedBy !== undefined ? { stoppedBy: run.stoppedBy } : {}),
      },
    ];
  });
}

/**
 * `hook:inspect-chat-plugin-dependencies` routed to `core-daemon`
 * (`core.initiatedWork.hookRun.inspectChatPluginDependencies`).
 */
export async function inspectHookChatPluginDependenciesInDaemon(
  request: InspectHookChatPluginDependenciesRequest,
  _caller: CanopyCallerDescriptor,
  inProcess: () => Promise<InspectHookChatPluginDependenciesResponse>,
  deps: DaemonHookRouteDependencies = {},
): Promise<InspectHookChatPluginDependenciesResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');

  const select = deps.select ?? selectDaemonHookRuns;
  if (!select()) return inProcess();
  // DEBT(R1, CAN-9913): every caller main admitted reads from the daemon on
  // main's own proven-peer session; an outage fails closed for all of them.

  const session = await openFailClosedSession(
    'hookChatPluginDependenciesInspect',
    deps,
  );

  if (
    !session.manifest.has(
      'operations',
      'core.initiatedWork.hookRun.inspectChatPluginDependencies',
    )
  ) {
    // R5 host selection (Ruling 9812): older daemon or unproven peer.
    logFallback('hookChatPluginDependenciesInspect', 'capability_unavailable');
    return inProcess();
  }

  try {
    const installedCatalog = deps.loadCatalogSummary
      ? await deps.loadCatalogSummary()
      : await buildPortableCatalogSummary(await loadShareablePluginCatalog());
    return await session.query(
      'core.initiatedWork.hookRun.inspectChatPluginDependencies',
      {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        installedCatalog,
      },
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_runs', reason);
      logUnavailable('hookChatPluginDependenciesInspect', reason);
      throw hookRunsUnavailable();
    }
    const payload = errorPayloadOf(error);
    if (payload?.kind === 'not_found') {
      logUnavailable(
        'hookChatPluginDependenciesInspect',
        payload.kind,
        payload.code,
      );
      throw hookRunsUnavailable();
    }
    if (
      payload?.kind === 'capability_unavailable' ||
      payload?.kind === 'internal'
    ) {
      logFallback(
        'hookChatPluginDependenciesInspect',
        payload.kind,
        payload.code,
      );
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
