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
  type HookRunCause,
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
import { isDaemonRoutableWindowCaller } from './daemon-routable-caller';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_HOOK_RUNS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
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
  readonly getWindow?: RunHookOptions['getWindow'];
}

interface TrackedDaemonHookRun {
  readonly runId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
  readonly hookKey: string;
  readonly startedByDaemon?: true;
  readonly abortQueued: () => void;
}

interface UncertainDaemonHookScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}

const activeDaemonHookRuns = new Map<string, TrackedDaemonHookRun>();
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

export function selectDaemonHookRuns(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_HOOK_RUNS_PLATFORMS[platform] === true;
}

function isDaemonLatched(): boolean {
  return getElectronDaemonHealth().isLatched();
}

function hookRunsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function hookRunRefused(
  operation: string,
  reason: string,
  code?: string,
): CanopyOperationError {
  logUnavailable(operation, reason, code);
  return hookRunsUnavailable();
}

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

async function openFailClosedSession(
  operation: string,
): Promise<DaemonHookRunsClient> {
  if (isDaemonLatched()) {
    logUnavailable(operation, 'latched');
    throw hookRunsUnavailable();
  }
  try {
    return await hookRunsSession();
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
  callbacks.onComplete?.(hook, event.result, event.runId);
}

export async function runHookInDaemon(
  request: HookRunRequest,
  caller: CanopyCallerDescriptor,
  callbacks: DaemonHookRunCallbacks,
): Promise<HookRunResponse> {
  ensureDaemonHookRunBindings();
  if (!selectDaemonHookRuns())
    throw hookRunRefused('hookRun', 'host_unselected');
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
  assertNotSplitLocked(projectId, target.worktreeId, 'running a hook');
  assertWorkspaceTargetRuntimeStartAllowed(projectId, target.worktreeId);

  const session = await openFailClosedSession('hookRun');

  if (
    !session.manifest.has('operations', 'core.initiatedWork.hookRun.start') ||
    !session.manifest.has('streams', 'core.initiatedWork.hookRun.events')
  ) {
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
          const timeoutSeconds =
            (await readPreferencesFile()).scriptTimeoutMinutes * 60;
          const baseEnv = buildWorktreeDataEnv(
            projectId,
            target.worktreeId,
            undefined,
            { runtime: 'canopy' },
          );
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
          const projectOwner =
            (session.manifest.schemaRevisions?.get(
              'core.initiatedWork.hookRun.start',
            ) ?? 1) >= CORE_HOOK_RUN_MANUAL_FIRING_REVISION
              ? await savedProjectOwner(projectId, target.worktreeId).catch(
                  () => undefined,
                )
              : undefined;
          if (projectOwner) {
            const getWindow = callbacks.getWindow ?? ((): null => null);
            const byPerson = isDaemonRoutableWindowCaller(caller);
            const options = manualRunOptions(
              request,
              getWindow,
              byPerson,
            ).catch(() => null);
            manualDaemonRuns.set(runId, {
              signal: queueController.signal,
              launched: new Map(),
              answers: new Map(),
              ended: new AbortController(),
              options: () => options,
              read: () => manualRunOptions(request, getWindow, byPerson),
              ...(byPerson && { cause: { kind: 'person' as const } }),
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
  readonly runId: string;
  readonly read?: () => Promise<RunHookOptions | null>;
  readonly launched: Map<number, Promise<unknown>>;
  readonly answers: Map<number, Promise<CoreHookQueueHostAnswer>>;
  readonly ended: AbortController;
}
type Terminals = Pick<DaemonFiring, 'launched' | 'ended' | 'answers'>;

async function endTerminals(run?: Terminals): Promise<void> {
  run?.ended.abort();
  await Promise.allSettled([...(run?.launched.values() ?? [])]);
}

const daemonFirings = new Map<string, DaemonFiring>();

const manualDaemonRuns = new Map<
  string,
  Terminals & {
    readonly signal: AbortSignal;
    readonly options: () => Promise<RunHookOptions | null>;
    readonly read: () => Promise<RunHookOptions | null>;
    readonly cause?: HookRunCause;
    causeSaved?: Promise<void>;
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

async function saveManualRunCause(
  operationId: string,
  cause: HookRunCause,
): Promise<void> {
  try {
    const { getHookInitiatedWork } = await import('../lib/hook-initiated-work');
    await getHookInitiatedWork().recordRunCause(operationId, cause);
  } catch (error) {
    logMainProcessWarn('[hooks] could not save what started a hook run', error);
  }
}

async function manualRunOptions(
  request: HookRunRequest,
  getWindow: RunHookOptions['getWindow'],
  startedByPerson: boolean,
): Promise<RunHookOptions | null> {
  const { manualHookRunOptions } = await import('../services/hooks-service');
  return manualHookRunOptions(request, getWindow, startedByPerson);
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
  if (run.cause)
    await (run.causeSaved ??= saveManualRunCause(
      request.runOperationId,
      run.cause,
    ));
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

type DaemonHookRunStarted = Extract<
  CoreHookQueueHostRequest,
  { step: 'hookRunStarted' }
>;

interface DaemonStartedRun extends Terminals {
  readonly operationId: string;
  readonly stop: AbortController;
  readonly options: () => Promise<RunHookOptions | null>;
  readonly read: () => Promise<RunHookOptions | null>;
}

const REPLAYED_HOOK_EVENTS = 64;
const daemonStartedRuns = new Map<string, DaemonStartedRun>();
const seenDaemonHookEvents = new Map<string, number>();
const followedDaemonRuns = new Map<string, Promise<boolean>>();

function startedRunRequest(run: DaemonHookRunStarted): HookRunRequest {
  const { workspaceId, worktreeId } = run.scope;
  const { triggerName, target } = run;
  if (target === 'project')
    return { target, projectId: workspaceId, worktreeId, triggerName };
  if (target === 'workspace-root')
    return { target, workspaceId, worktreeId, triggerName };
  return {
    target,
    workspaceId,
    worktreeId,
    repoId: run.repoId ?? '',
    triggerName,
  };
}

async function daemonStartedFiring(
  request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
): Promise<DaemonFiring | undefined> {
  const run = daemonStartedRuns.get(request.runId);
  if (!run || run.operationId !== request.runOperationId) return undefined;
  const options = await run.options();
  if (!options) return undefined;
  return {
    options,
    control: {
      operationId: run.operationId,
      signal: run.stop.signal,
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

export async function followDaemonHookRun(
  started: DaemonHookRunStarted,
): Promise<void> {
  const { runId } = started;
  const earlier = followedDaemonRuns.get(runId);
  const following = (async (): Promise<boolean> =>
    (earlier !== undefined && (await earlier.catch(() => false))) ||
    (await followDaemonHookRunOnce(started)))();
  followedDaemonRuns.set(runId, following);
  try {
    await following;
  } finally {
    if (followedDaemonRuns.get(runId) === following)
      followedDaemonRuns.delete(runId);
  }
}

async function followDaemonHookRunOnce(
  started: DaemonHookRunStarted,
): Promise<boolean> {
  const { runId } = started;
  ensureDaemonHookRunBindings();
  const { workspaceId: projectId, worktreeId } = started.scope;
  const request = startedRunRequest(started);
  const read = async (): Promise<RunHookOptions | null> => {
    const { getDaemonHookRunHost } = await import('../lib/hook-initiated-work');
    const options = await manualRunOptions(
      request,
      getDaemonHookRunHost().getWindow,
      false,
    );
    return options && { ...options, invocation: 'automatic', pause: 'enforce' };
  };
  let options: Promise<RunHookOptions | null> | undefined;
  const stop = new AbortController();
  const run: DaemonStartedRun = {
    operationId: started.runOperationId,
    stop,
    launched: new Map(),
    answers: new Map(),
    ended: new AbortController(),
    options: () => (options ??= read()),
    read,
  };
  daemonStartedRuns.set(runId, run);
  activeDaemonHookRuns.set(runId, {
    runId,
    projectId,
    worktreeId,
    ...(started.repoId !== undefined ? { repoId: started.repoId } : {}),
    hookKey: started.hookKey,
    startedByDaemon: true,
    abortQueued: () => stop.abort(),
  });
  notifyExternalActiveHookRunsChanged();
  let completed = false;
  try {
    const { getDaemonHookRunHost } = await import('../lib/hook-initiated-work');
    const events = getDaemonHookRunHost().events(projectId, worktreeId);
    const refOf = (hook: HookDescriptor): HookRunLogRef => ({
      projectId,
      worktreeId,
      hook,
      runId,
    });
    const callbacks: DaemonHookRunCallbacks = {
      onStarted: (hook) => events.onStarted?.(hook, refOf(hook)),
      onOutput: (hook, lines, _runId, activeActionIndex) =>
        events.onOutput?.(hook, lines, refOf(hook), activeActionIndex),
      onComplete: (hook, result) =>
        events.onComplete?.(hook, result, refOf(hook)),
    };
    const session = await openFailClosedSession('hookFollow');
    let replayed = Math.min(
      seenDaemonHookEvents.get(runId) ?? 0,
      REPLAYED_HOOK_EVENTS,
    );
    await new Promise<void>((resolve, reject) => {
      session.signal.addEventListener('abort', () => resolve(), { once: true });
      session
        .openStream('core.initiatedWork.hookRun.events', {
          workspaceId: projectId,
          worktreeId,
          runId,
        })
        .then((handle) => {
          handle.onFrame((frame) => {
            if (frame.kind === 'end') {
              handle.close();
              resolve();
              return;
            }
            const event = frame.item;
            if (event.kind === 'complete') {
              completed = true;
              seenDaemonHookEvents.delete(runId);
            } else {
              if (replayed > 0) {
                replayed -= 1;
                return;
              }
              seenDaemonHookEvents.set(
                runId,
                (seenDaemonHookEvents.get(runId) ?? 0) + 1,
              );
            }
            forwardStreamEvent(event, callbacks);
          });
        }, reject);
    });
    return completed;
  } finally {
    await endTerminals(run);
    daemonStartedRuns.delete(runId);
    activeDaemonHookRuns.delete(runId);
    notifyExternalActiveHookRunsChanged();
  }
}

export async function answerDaemonHookAction(
  request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  terminal?: DaemonHookTerminal,
): Promise<CoreHookQueueHostAnswer> {
  const firing =
    daemonFirings.get(request.runOperationId) ??
    (await manualDaemonFiring(request)) ??
    (await daemonStartedFiring(request));
  const action = firing?.options.hook.actions[request.actionIndex];
  const kind =
    action?.type === 'command' && action.interactive === true
      ? 'terminal'
      : action?.type;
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
      request.action ? request.definitionSource : undefined,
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

export async function runFiredHookInDaemon(
  options: RunHookOptions,
  control: InitiatedWorkRunControl,
): Promise<HookRunResponse> {
  if (!selectDaemonHookRuns())
    throw hookRunRefused('hookFire', 'host_unselected');
  if (options.hook.actions.length === 0) return NO_ACTION_FIRING;
  const timeoutSeconds = firedHookTimeout(options.timeoutSeconds);
  const target = firedHookTarget(options);
  const { projectId, worktreeId, hook } = options;

  const session = await openFailClosedSession('hookFire');
  if (
    !session.manifest.has('operations', 'core.initiatedWork.hookRun.start') ||
    !session.manifest.has('streams', 'core.initiatedWork.hookRun.events') ||
    (session.manifest.schemaRevisions?.get(
      'core.initiatedWork.hookRun.start',
    ) ?? 1) < CORE_HOOK_RUN_FIRING_REVISION
  ) {
    throw hookRunRefused('hookFire', 'capability_unavailable');
  }
  const execution = hostExecutionFromEnv(
    buildWorktreeDataEnv(projectId, worktreeId, options.env, {
      runtime: 'canopy',
    }),
  );
  if (!execution) {
    throw hookRunRefused('hookFire', 'environment_unrepresentable');
  }
  if (control.signal.aborted)
    return cancelledFiring('Hook run cancelled before start.');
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

export async function stopWorktreeHooksInDaemon(args: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}): Promise<void> {
  ensureDaemonHookRunBindings();
  const matched = abortQueuedDaemonRuns(
    (run) =>
      run.projectId === args.projectId &&
      run.worktreeId === args.worktreeId &&
      (args.repoId === undefined || run.repoId === args.repoId),
  );
  const hasUncertain = hasUncertainDaemonHookScope(args);
  if (
    !selectDaemonHookRuns() ||
    isDaemonLatched() ||
    (!matched && !hasUncertain)
  ) {
    return;
  }
  let session: DaemonHookRunsClient;
  try {
    session = await hookRunsSession();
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

export async function stopAllDaemonHooks(): Promise<void> {
  ensureDaemonHookRunBindings();
  const scopes = new Map<string, { projectId: string; worktreeId: string }>();
  for (const run of activeDaemonHookRuns.values()) {
    if (run.startedByDaemon) continue;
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
    Array.from(scopes.values(), (scope) => stopWorktreeHooksInDaemon(scope)),
  );
}

export async function stopHookInDaemon(
  request: HookStopRequest,
  _caller: CanopyCallerDescriptor,
  inProcess: () => Promise<HookRunResponse | null>,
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

  if (!selectDaemonHookRuns()) return inProcess();
  const stopInProcessThenFail = async (reason: string): Promise<never> => {
    await inProcess();
    logUnavailable('hookStop', reason);
    throw hookRunsUnavailable();
  };
  if (isDaemonLatched()) {
    return stopInProcessThenFail('latched');
  }

  let session: DaemonHookRunsClient;
  try {
    session = await hookRunsSession();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_runs', reason);
      return stopInProcessThenFail(reason);
    }
    throw error;
  }

  if (!session.manifest.has('operations', 'core.initiatedWork.hookRun.stop')) {
    logFallback('hookStop', 'capability_unavailable');
    return inProcess();
  }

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

async function openHookRunReadSession(
  operation: string,
  name:
    | 'core.initiatedWork.hookRun.list'
    | 'core.initiatedWork.hookRun.history'
    | 'core.initiatedWork.hookRun.inspectChatPluginDependencies',
): Promise<DaemonHookRunsClient> {
  if (!selectDaemonHookRuns())
    throw hookRunRefused(operation, 'host_unselected');
  const session = await openFailClosedSession(operation);
  if (!session.manifest.has('operations', name)) {
    throw hookRunRefused(operation, 'capability_unavailable');
  }
  return session;
}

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

export async function loadWorktreeHookRunsInDaemon(
  request: LoadWorktreeHookRunsRequest,
): Promise<HookRunSnapshot[]> {
  ensureDaemonHookRunBindings();
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const operation = 'hookLoadWorktreeRuns';
  const session = await openHookRunReadSession(
    operation,
    'core.initiatedWork.hookRun.list',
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

export interface HookRunHistoryRecord extends HookRunSnapshot {
  readonly runId: string;
  readonly invocation: 'automatic' | 'manual';
  readonly operationId?: string;
  readonly stoppedBy?: 'commandGate';
}

export async function readHookRunHistoryInDaemon(request: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly runId?: string;
  readonly operationId?: string;
  readonly maxLines?: number;
}): Promise<HookRunHistoryRecord[]> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.runId !== undefined) validateId(request.runId, 'runId');
  const operation = 'hookRunHistory';
  const session = await openHookRunReadSession(
    operation,
    'core.initiatedWork.hookRun.history',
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

export async function inspectHookChatPluginDependenciesInDaemon(
  request: InspectHookChatPluginDependenciesRequest,
): Promise<InspectHookChatPluginDependenciesResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const operation = 'hookChatPluginDependenciesInspect';
  const session = await openHookRunReadSession(
    operation,
    'core.initiatedWork.hookRun.inspectChatPluginDependencies',
  );
  try {
    const installedCatalog = await buildPortableCatalogSummary(
      await loadShareablePluginCatalog(),
    );
    return await session.query(
      'core.initiatedWork.hookRun.inspectChatPluginDependencies',
      {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        installedCatalog,
      },
    );
  } catch (error) {
    throw hookRunReadFailure(operation, error);
  }
}
