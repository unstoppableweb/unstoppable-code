import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import type {
  MemoryChatsLearnParams,
  MemoryChatsLearnResult,
  WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { onElectronDaemonConnectionsDisposed } from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  getDaemonPipelineOwnerClient,
  isDaemonOwnerUnavailable,
  type ElectronDaemonOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { selectDaemonMemoryRoute } from './daemon-memory-session';
import {
  resolveLocalMemoryScope,
  type ResolvedLocalMemoryScope,
} from '../memory/local/scope-resolver';
import {
  confirmDeviceLocalRouting,
  localMemoryRoutingSettled,
} from '../memory/local/replica-hooks';
import {
  checkChatLearningModelOnHost,
  extractChatLearningEvidenceOnHost,
  extractChatLearningFactsOnHost,
  isScopeBindingCurrent,
  readChatLearningHostState,
  watchScopeLearningGuards,
} from '../memory/local/transcript-learning';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';

const LEASE_REQUIRED =
  'This operation requires a live client lease on this connection.';
const CONSUMER = 'memory_chats_learn';
const OWNER_SCOPE = 'core:memory';
const DAEMON_OP = 'core.memory.chats.learn';
const SKIPPED: MemoryChatsLearnResult = { status: 'skipped', notes: 0 };

export const DAEMON_MEMORY_CHATS_LEARN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

function replicaUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Chat learning is not available for synced memory.',
    retry: { kind: 'never' },
  });
}

function toOpError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function ownerOk(
  value: Extract<
    DaemonPipelineOwnerAnswer['result'],
    { status: 'owner' }
  >['value'],
): DaemonPipelineOwnerAnswer {
  return { result: { status: 'owner', value } };
}

interface ActiveLearningRun {
  readonly accountId: string | null;
  readonly scope: Extract<
    LocalMemoryScopeRequest,
    { scope: 'user' | 'workspace' }
  >;
  readonly initialScope: ResolvedLocalMemoryScope;
  readonly controller: AbortController;
}

let activeLearningRun: ActiveLearningRun | null = null;

interface DaemonLearningRun extends ActiveLearningRun {
  readonly stopGuards: () => void;
  openRequests: number;
  lastRequestAt: number;
}

const DAEMON_RUN_IDLE_MS = 60_000;
let daemonLearningRun: DaemonLearningRun | null = null;

function endDaemonLearningRun(): void {
  const run = daemonLearningRun;
  daemonLearningRun = null;
  run?.stopGuards();
  run?.controller.abort();
}

function currentDaemonLearningRun(): DaemonLearningRun | null {
  const run = daemonLearningRun;
  if (
    run?.openRequests === 0 &&
    Date.now() - run.lastRequestAt > DAEMON_RUN_IDLE_MS
  )
    endDaemonLearningRun();
  return daemonLearningRun;
}

async function startDaemonLearningRun(
  workspaceId: string | undefined,
): Promise<void> {
  endDaemonLearningRun();
  const before = readChatLearningHostState();
  try {
    await localMemoryRoutingSettled();
    await confirmDeviceLocalRouting();
  } catch {
    return;
  }
  if (activeLearningRun || daemonLearningRun) return;
  const { flagEnabled, chatsIdle, accountBound, accountId } =
    readChatLearningHostState();
  const scope: ActiveLearningRun['scope'] =
    workspaceId === undefined
      ? { scope: 'user' }
      : { scope: 'workspace', workspaceId };
  const initialScope = resolveLocalMemoryScope(scope);
  const { location, signedInAccountId } = initialScope;
  if (
    !flagEnabled ||
    !chatsIdle ||
    !before.accountBound ||
    !accountBound ||
    accountId !== before.accountId ||
    location !== 'device-local' ||
    (signedInAccountId !== null && signedInAccountId !== accountId)
  )
    return;
  const controller = new AbortController();
  daemonLearningRun = {
    accountId,
    scope,
    initialScope,
    controller,
    stopGuards: watchScopeLearningGuards(scope, initialScope, accountId, () =>
      controller.abort(),
    ),
    openRequests: 0,
    lastRequestAt: Date.now(),
  };
}

async function serveMemoryOwnerRequest(
  envelope: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const req = envelope.request;
  if (req.action === 'owner.memory.chatsLearn.checkModel' && !activeLearningRun)
    await startDaemonLearningRun(req.workspaceId);
  const run = currentDaemonLearningRun();
  if (run) run.openRequests += 1;
  try {
    return await handleMemoryOwnerRequest(envelope, signal);
  } finally {
    if (run) {
      run.openRequests -= 1;
      run.lastRequestAt = Date.now();
    }
  }
}

async function handleMemoryOwnerRequest(
  envelope: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const req = envelope.request;
  const run = activeLearningRun ?? daemonLearningRun;
  const runSignal = run?.controller.signal;
  const scopeOk = (): boolean => {
    if (!run || !runSignal || runSignal.aborted) return false;
    if (isScopeBindingCurrent(run.scope, run.initialScope)) return true;
    run.controller.abort();
    return false;
  };
  const boundHostState = (): ReturnType<
    typeof readChatLearningHostState
  > | null => {
    if (!run || !scopeOk()) return null;
    const state = readChatLearningHostState();
    return state.accountBound && state.accountId === run.accountId
      ? state
      : null;
  };
  const forRunScope = (workspaceId: string | undefined): boolean =>
    workspaceId ===
    (run?.scope.scope === 'workspace' ? run.scope.workspaceId : undefined);
  const boundSignal = (): AbortSignal =>
    runSignal ? AbortSignal.any([signal, runSignal]) : signal;
  switch (req.action) {
    case 'owner.memory.chatsLearn.hostState':
      return ownerOk({
        kind: 'memory.chatsLearn.hostState',
        ...((run ? boundHostState() : readChatLearningHostState()) ?? {
          flagEnabled: false,
          chatsIdle: readChatLearningHostState().chatsIdle,
          accountBound: false,
          accountId: null,
        }),
      });
    case 'owner.memory.chatsLearn.checkModel':
      return ownerOk({
        kind: 'memory.chatsLearn.checkModel',
        admitted:
          forRunScope(req.workspaceId) &&
          boundHostState() !== null &&
          (await checkChatLearningModelOnHost(req)) &&
          scopeOk(),
      });
    case 'owner.memory.chatsLearn.extractEvidence':
      return ownerOk({
        kind: 'memory.chatsLearn.extractEvidence',
        ...(run && scopeOk()
          ? await extractChatLearningEvidenceOnHost(
              req,
              boundSignal(),
              run.accountId,
              scopeOk,
            )
          : { status: 'unavailable' as const }),
      });
    case 'owner.memory.chatsLearn.extractFacts':
      return ownerOk({
        kind: 'memory.chatsLearn.extractFacts',
        ...(run &&
        forRunScope(
          req.scope.memory === 'workspace' ? req.scope.workspaceId : undefined,
        ) &&
        scopeOk()
          ? await extractChatLearningFactsOnHost(
              {
                scope:
                  req.scope.memory === 'workspace'
                    ? { scope: 'workspace', workspaceId: req.scope.workspaceId }
                    : { scope: 'user' },
                workOwner: req.workOwner,
                auditContext: req.auditContext,
                prompt: req.prompt,
              },
              boundSignal(),
              run.accountId,
              scopeOk,
            )
          : { status: 'cancelled' as const }),
      });
    default:
      return {
        result: {
          status: 'failure',
          failureReason: null,
          message: 'Unsupported memory owner request.',
          outputs: {},
        },
      };
  }
}

let ownerHandlerInstalled = false;
let stopOwnerClosedListener: (() => void) | null = null;

if (typeof onElectronDaemonConnectionsDisposed === 'function') {
  onElectronDaemonConnectionsDisposed(() => {
    activeLearningRun?.controller.abort();
    activeLearningRun = null;
    endDaemonLearningRun();
    if (!ownerHandlerInstalled) return;
    ownerHandlerInstalled = false;
    stopOwnerClosedListener?.();
    stopOwnerClosedListener = null;
    setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, null);
  });
}

export function serveChatLearningOwnerRequests(): void {
  if (ownerHandlerInstalled) return;
  setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, serveMemoryOwnerRequest);
  stopOwnerClosedListener = onDaemonPipelineOwnerClosed(endDaemonLearningRun);
  ownerHandlerInstalled = true;
}

async function acquireOwnerClient(): Promise<ElectronDaemonOwnerClient | null> {
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled(CONSUMER, true);
  serveChatLearningOwnerRequests();
  let client: ElectronDaemonOwnerClient;
  try {
    await ensureDaemonPipelineOwnerSettlement();
    client = await getDaemonPipelineOwnerClient();
  } catch (error) {
    if (isDaemonOwnerUnavailable(error)) return null;
    const reason = daemonUnreachableReason(
      markUnreachable(error, 'host_unavailable'),
    );
    if (reason !== null) {
      health.noteFallback(CONSUMER, reason);
      return null;
    }
    throw toOpError(error);
  }
  return client.manifest.has('operations', DAEMON_OP) ? client : null;
}

export async function learnFromChatsInDaemon(
  params: MemoryChatsLearnParams,
  scope: Extract<LocalMemoryScopeRequest, { scope: 'user' | 'workspace' }>,
  context: CanopyHandlerContext,
  onCommitted?: (changedScope: LocalMemoryScopeRequest) => void,
): Promise<MemoryChatsLearnResult> {
  const health = getElectronDaemonHealth();
  if (!selectDaemonMemoryRoute(DAEMON_MEMORY_CHATS_LEARN_PLATFORMS))
    throw daemonWorktreeReadUnavailable();
  if (activeLearningRun) return SKIPPED;
  try {
    await localMemoryRoutingSettled();
    await confirmDeviceLocalRouting();
  } catch {
    return SKIPPED;
  }
  if (activeLearningRun) return SKIPPED;
  const initialScope = resolveLocalMemoryScope(scope);
  if (initialScope.location === 'account-replica') throw replicaUnavailable();
  const client = await acquireOwnerClient();
  if (!client) throw daemonWorktreeReadUnavailable();
  if (activeLearningRun) return SKIPPED;
  if (!isScopeBindingCurrent(scope, initialScope)) {
    if (resolveLocalMemoryScope(scope).location === 'account-replica')
      throw replicaUnavailable();
    return SKIPPED;
  }
  const ctxSignal = context.signal;
  const { flagEnabled, chatsIdle, accountBound, accountId } =
    readChatLearningHostState();
  if (!flagEnabled || !chatsIdle || !accountBound || ctxSignal.aborted) {
    return SKIPPED;
  }
  if (currentDaemonLearningRun()) return SKIPPED;
  const runController = new AbortController();
  const runSignal = runController.signal;
  const stopRunGuards = watchScopeLearningGuards(
    scope,
    initialScope,
    accountId,
    () => runController.abort(),
    ctxSignal,
  );
  const run: ActiveLearningRun = {
    accountId,
    scope,
    initialScope,
    controller: runController,
  };
  activeLearningRun = run;
  const rpc = client.instruction(DAEMON_OP, params);
  void rpc
    .catch(() => undefined)
    .finally(() => {
      if (activeLearningRun === run) activeLearningRun = null;
      stopRunGuards();
    });
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void =>
      reject(
        new CanopyOperationError({
          kind: 'cancelled',
          message: 'Chat learning was cancelled.',
          retry: { kind: 'never' },
        }),
      );
    if (runSignal.aborted) {
      fail();
      return;
    }
    onAbort = fail;
    runSignal.addEventListener('abort', fail, { once: true });
  });
  try {
    const result = await Promise.race([rpc, aborted]);
    if (result.status === 'learned' && result.notes > 0) {
      onCommitted?.(scope);
    }
    return result;
  } catch (error) {
    const payload =
      error instanceof CanopyClientError ||
      error instanceof CanopyOperationError
        ? error.payload
        : undefined;
    if (
      payload?.kind === 'not_found' &&
      payload.code === undefined &&
      payload.message === LEASE_REQUIRED
    ) {
      throw daemonWorktreeReadUnavailable();
    }
    if (runSignal.aborted && !ctxSignal.aborted) return SKIPPED;
    if (client.signal.aborted && !ctxSignal.aborted) {
      health.noteFallback(CONSUMER, 'connection_lost');
    }
    throw toOpError(error);
  } finally {
    if (onAbort) runSignal.removeEventListener('abort', onAbort);
  }
}
