import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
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
import {
  resolveLocalMemoryScope,
  type ResolvedLocalMemoryScope,
} from '../memory/local/scope-resolver';
import { requestLocalMemoryConsolidation } from '../memory/local/consolidation-scheduler';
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
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';

const LEASE_REQUIRED =
  'This operation requires a live client lease on this connection.';
const CONSUMER = 'memory_chats_learn';
const OWNER_SCOPE = 'core:memory';
const DAEMON_OP = 'core.memory.chats.learn';
const SKIPPED: MemoryChatsLearnResult = { status: 'skipped', notes: 0 };

/**
 * Which hosts route `core.memory.chats.learn` to `core-daemon` (CAN-9910 M2c).
 * All desktop platforms including Windows are enabled; non-owner desktops
 * (including Windows hosts without a daemon owner credential under
 * CAN-5771 D19) fall back in process before send.
 */
export const DAEMON_MEMORY_CHATS_LEARN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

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

async function handleMemoryOwnerRequest(
  envelope: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const req = envelope.request;
  const run = activeLearningRun;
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
  const boundSignal = (): AbortSignal =>
    runSignal ? AbortSignal.any([signal, runSignal]) : signal;
  switch (req.action) {
    case 'owner.memory.chatsLearn.hostState':
      return ownerOk({
        kind: 'memory.chatsLearn.hostState',
        ...(boundHostState() ?? {
          flagEnabled: false,
          chatsIdle: false,
          accountBound: false,
          accountId: null,
        }),
      });
    case 'owner.memory.chatsLearn.checkModel':
      return ownerOk({
        kind: 'memory.chatsLearn.checkModel',
        admitted:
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
        ...(run && scopeOk()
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

if (typeof onElectronDaemonConnectionsDisposed === 'function') {
  onElectronDaemonConnectionsDisposed(() => {
    activeLearningRun?.controller.abort();
    activeLearningRun = null;
    if (!ownerHandlerInstalled) return;
    ownerHandlerInstalled = false;
    setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, null);
  });
}

async function acquireOwnerClient(): Promise<ElectronDaemonOwnerClient | null> {
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled(CONSUMER, true);
  if (!ownerHandlerInstalled) {
    setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, handleMemoryOwnerRequest);
    ownerHandlerInstalled = true;
  }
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

/**
 * Routes device-local `core.memory.chats.learn` to `core-daemon` over Electron
 * main's proven owner session. Account replicas, non-owner desktops, and
 * unreachable daemons fall back to `inProcess()` BEFORE send; once dispatched,
 * a transport error never falls back so interval/budget/LLM execution never
 * runs twice.
 */
export async function learnFromChatsInDaemon(
  params: MemoryChatsLearnParams,
  scope: Extract<LocalMemoryScopeRequest, { scope: 'user' | 'workspace' }>,
  context: CanopyHandlerContext,
  inProcess: () => Promise<MemoryChatsLearnResult>,
  onCommitted?: (changedScope: LocalMemoryScopeRequest) => void,
): Promise<MemoryChatsLearnResult> {
  const health = getElectronDaemonHealth();
  // Only the platform and latch check is guarded: a failed in-process learn
  // must reject, not run a second time.
  let local: boolean;
  try {
    const supported =
      DAEMON_MEMORY_CHATS_LEARN_PLATFORMS[hostPlatformOperatingSystem()] ===
      true;
    local = !supported || health.isLatched();
  } catch {
    local = true;
  }
  if (local) return inProcess();
  if (activeLearningRun) return SKIPPED;
  // Where a signed-in account's scope lives is core-daemon's answer. Settle
  // it, and re-read it once, before choosing the writer: during first enable
  // the projection can still name the old device-local folder after the
  // daemon registered the replica. Unknown routing skips this run; the
  // daemon also checks live ownership under the scope lock before it
  // publishes.
  try {
    await localMemoryRoutingSettled();
    await confirmDeviceLocalRouting();
  } catch {
    return SKIPPED;
  }
  if (activeLearningRun) return SKIPPED;
  const initialScope = resolveLocalMemoryScope(scope);
  if (initialScope.location === 'account-replica') return inProcess();
  const client = await acquireOwnerClient();
  if (!client) return inProcess();
  if (activeLearningRun) return SKIPPED;
  if (!isScopeBindingCurrent(scope, initialScope)) {
    return resolveLocalMemoryScope(scope).location === 'account-replica'
      ? inProcess()
      : SKIPPED;
  }
  const ctxSignal = context.signal;
  const { flagEnabled, chatsIdle, accountBound, accountId } =
    readChatLearningHostState();
  if (!flagEnabled || !chatsIdle || !accountBound || ctxSignal.aborted) {
    return SKIPPED;
  }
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
  // Do not pass runSignal into client.instruction: core-client only abandons
  // the reply locally without cancelling daemon execution. Instead, keep the
  // cancelled run pinned until the daemon RPC settles so every late owner
  // callback fails closed and no overlapping run can clobber it.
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
      await requestLocalMemoryConsolidation(scope);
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
      return await inProcess();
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
