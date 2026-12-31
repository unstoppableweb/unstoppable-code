import { randomUUID } from 'node:crypto';
import type {
  ForeignActivityProjection,
  ForeignActivityStopRequest,
} from '@canopy/protocol/foreign-activity';
import type { CoreWorkspaceForeignActivitySourceOperation } from '@canopy/protocol/canopy-core';
import { getAllActiveSessionInfos } from '@canopy/core-runtime/node/agent/session';
import type * as DaemonForeignActivityRoute from '../canopy-runtime/daemon-foreign-activity-route';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import type { ForeignActivityOperation } from './foreign-activity-ledger';
import {
  foreignActivitySourceSnapshot,
  publishForeignChatRetryActivity,
  resetForeignActivitySources,
  subscribeForeignActivitySources,
} from './foreign-activity-sources';

export const FOREIGN_ACTIVITY_CHANGED_ERROR =
  'Activity changed. Open the project to continue.';
export const FOREIGN_ACTIVITY_INACTIVE_ERROR =
  'This operation is no longer active.';
export const FOREIGN_ACTIVITY_BUSY_ERROR = 'Chat is busy. Try Stop again.';

export function foreignActivityEnabled(): boolean {
  return organizationProjectsAvailable();
}

let daemonRoutePromise: Promise<typeof DaemonForeignActivityRoute> | null =
  null;

/**
 * Lazy-load the daemon route so `canopy-runtime` stays out of the static
 * import graph of main-process modules until foreign activity runs.
 */
function loadDaemonRoute(): Promise<typeof DaemonForeignActivityRoute> {
  daemonRoutePromise ??=
    import('../canopy-runtime/daemon-foreign-activity-route');
  return daemonRoutePromise;
}

function organizationIds(): string[] {
  return getWorkspaceContextService()
    .getState()
    .organizations.map((organization) => organization.id);
}

function toSourceOperation(
  operation: ForeignActivityOperation,
): CoreWorkspaceForeignActivitySourceOperation {
  return {
    source: operation.source,
    operationId: operation.operationId,
    workspaceId: operation.workspaceId,
    worktreeId: operation.worktreeId,
    ...(operation.chatId !== undefined ? { chatId: operation.chatId } : {}),
    active: operation.active,
    resultToken: operation.resultToken,
    unreadToken: operation.unreadToken,
  };
}

export interface ForeignActivityCarryoverServiceOptions {
  readonly initRetryInitialDelayMs?: number;
  readonly initRetryMaxDelayMs?: number;
  readonly initRetryMaxAttempts?: number;
  readonly streamReconnectInitialBackoffMs?: number;
  readonly streamReconnectMaxBackoffMs?: number;
}

const DEFAULT_INIT_RETRY_INITIAL_DELAY_MS = 250;
const DEFAULT_INIT_RETRY_MAX_DELAY_MS = 5_000;
const DEFAULT_INIT_RETRY_MAX_ATTEMPTS = 10;

/**
 * Coordinates desktop source observations, context/account transitions, and
 * startup hydration with `core-daemon`'s `core.workspace.foreignActivity.*`
 * store. `core-daemon` alone reads and writes `foreign-activity-ledger.json`
 * and computes the projection.
 */
export class ForeignActivityCarryoverService {
  private readonly listeners = new Set<
    (projection: ForeignActivityProjection) => void
  >();
  private readonly disposers: Array<() => void> = [];
  private readonly initRetryInitialDelayMs: number;
  private readonly initRetryMaxDelayMs: number;
  private readonly initRetryMaxAttempts: number;
  private readonly streamReconnectInitialBackoffMs: number | undefined;
  private readonly streamReconnectMaxBackoffMs: number | undefined;
  private generation = 0;
  private accountId = '';
  private closing = false;
  private lastBroadcastEpoch: string | null = null;
  private lastBroadcastSequence = -1;
  private daemonSessionSeq = 0;
  private daemonInitialized = false;
  private initialSyncAttempted = false;
  private initAttemptInFlight = false;
  private reinitRequested = false;
  private initializedDaemonInstanceId: string | null = null;
  private lastSeenStreamDaemonInstanceId: string | null = null;
  private initRetryAttempt = 0;
  private initRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private initialized: Promise<void> | undefined;
  private shutdownPromise: Promise<void> | undefined;

  constructor(options?: ForeignActivityCarryoverServiceOptions) {
    this.initRetryInitialDelayMs =
      options?.initRetryInitialDelayMs ?? DEFAULT_INIT_RETRY_INITIAL_DELAY_MS;
    this.initRetryMaxDelayMs =
      options?.initRetryMaxDelayMs ?? DEFAULT_INIT_RETRY_MAX_DELAY_MS;
    this.initRetryMaxAttempts =
      options?.initRetryMaxAttempts ?? DEFAULT_INIT_RETRY_MAX_ATTEMPTS;
    this.streamReconnectInitialBackoffMs =
      options?.streamReconnectInitialBackoffMs;
    this.streamReconnectMaxBackoffMs = options?.streamReconnectMaxBackoffMs;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    if (this.closing) return this.chain;
    this.chain = this.chain.then(task).catch((): void => {
      /* Observation cannot break execution. */
    });
    return this.chain;
  }

  private clearInitRetryTimer(): void {
    if (this.initRetryTimer !== undefined) {
      clearTimeout(this.initRetryTimer);
      this.initRetryTimer = undefined;
    }
  }

  private resetBroadcastWatermark(): void {
    this.lastBroadcastEpoch = null;
    this.lastBroadcastSequence = -1;
  }

  private emitProjection(projection: ForeignActivityProjection): void {
    if (this.closing) return;
    if (
      projection.epoch === this.lastBroadcastEpoch &&
      projection.sequence <= this.lastBroadcastSequence
    ) {
      return;
    }
    this.lastBroadcastEpoch = projection.epoch;
    this.lastBroadcastSequence = projection.sequence;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(projection);
      } catch {
        // A faulty listener cannot break delivery to others.
      }
    }
  }

  private scheduleInitRetry(): void {
    if (this.closing || this.daemonInitialized) return;
    if (this.initRetryTimer !== undefined) return;
    if (this.initRetryAttempt >= this.initRetryMaxAttempts) return;
    const delayMs = Math.min(
      this.initRetryInitialDelayMs * 2 ** this.initRetryAttempt,
      this.initRetryMaxDelayMs,
    );
    this.initRetryAttempt += 1;
    this.initRetryTimer = setTimeout((): void => {
      this.initRetryTimer = undefined;
      if (this.closing || this.daemonInitialized) return;
      void this.enqueueDaemonInitialize();
    }, delayMs);
    this.initRetryTimer.unref?.();
  }

  private handleDaemonSessionOpen(
    session: DaemonForeignActivityRoute.ForeignActivityEventsSessionInfo,
  ): void {
    if (this.closing) return;
    this.lastSeenStreamDaemonInstanceId = session.daemonInstanceId;
    if (session.isReconnect) {
      this.triggerReinitialize();
      return;
    }
    // First stream open: only re-initialize if the initial sync already ran
    // and failed, or if the daemon restarted before the stream attached.
    if (!this.initialSyncAttempted || this.initAttemptInFlight) return;
    if (
      !this.daemonInitialized ||
      (session.daemonInstanceId !== null &&
        this.initializedDaemonInstanceId !== null &&
        session.daemonInstanceId !== this.initializedDaemonInstanceId)
    ) {
      this.triggerReinitialize();
    }
  }

  private triggerReinitialize(): void {
    if (this.closing) return;
    this.daemonSessionSeq += 1;
    this.daemonInitialized = false;
    this.initializedDaemonInstanceId = null;
    this.initRetryAttempt = 0;
    this.clearInitRetryTimer();
    this.resetBroadcastWatermark();
    if (this.initAttemptInFlight) {
      this.reinitRequested = true;
      return;
    }
    void this.enqueueDaemonInitialize();
  }

  private enqueueDaemonInitialize(): Promise<void> {
    return this.enqueue(async (): Promise<void> => {
      await this.performDaemonInitialize();
    });
  }

  private async performDaemonInitialize(): Promise<void> {
    if (this.closing) return;
    this.clearInitRetryTimer();
    this.initAttemptInFlight = true;
    const sessionSeq = this.daemonSessionSeq;
    let shouldRetry = false;
    try {
      const startGeneration = this.generation;
      let account = await readCanopyCloudAccountWithStatus({ cache: false });
      if (
        account.status !== 'ok' &&
        !this.closing &&
        startGeneration === this.generation
      ) {
        account = await readCanopyCloudAccountWithStatus({ cache: false });
      }
      if (this.closing || sessionSeq !== this.daemonSessionSeq) return;
      const accountStatus =
        startGeneration !== this.generation
          ? 'ok'
          : account.status === 'ok'
            ? 'ok'
            : 'unavailable';
      if (startGeneration === this.generation && account.status === 'ok') {
        this.accountId = account.entry?.account?.id ?? '';
      }
      const generation = this.generation;
      const snapshot = foreignActivitySourceSnapshot();
      const contextState = getWorkspaceContextService().getState();
      const daemonRoute = await loadDaemonRoute();
      const result = await daemonRoute.syncForeignActivityInDaemon({
        kind: 'initialize',
        accountId: this.accountId,
        accountStatus,
        organizationProjectsAvailable: foreignActivityEnabled(),
        context: contextState.context,
        organizationIds: contextState.organizations.map((org) => org.id),
        snapshot,
      });
      if (this.closing || sessionSeq !== this.daemonSessionSeq) return;
      const syncedInstanceId =
        daemonRoute.getLastForeignActivityDaemonInstanceId();
      this.emitProjection(result.projection);
      if (
        generation === this.generation &&
        result.savedOperations &&
        result.savedOperations.length > 0
      ) {
        await this.hydrate(result.savedOperations, result.generation);
      }
      if (this.closing || sessionSeq !== this.daemonSessionSeq) return;
      if (
        this.lastSeenStreamDaemonInstanceId !== null &&
        syncedInstanceId !== null &&
        this.lastSeenStreamDaemonInstanceId !== syncedInstanceId
      ) {
        // The stream and the sync reached different daemon instances. Retry
        // with the bounded backoff so a lagging stream reconnect cannot spin
        // initialize in a tight loop.
        shouldRetry = true;
        return;
      }
      this.daemonInitialized = true;
      this.initializedDaemonInstanceId = syncedInstanceId;
      this.initRetryAttempt = 0;
    } catch {
      if (!this.closing && sessionSeq === this.daemonSessionSeq) {
        this.daemonInitialized = false;
        this.initializedDaemonInstanceId = null;
        shouldRetry = true;
      }
    } finally {
      this.initialSyncAttempted = true;
      this.initAttemptInFlight = false;
      // Runs on every exit, including the early returns above, so a
      // reinitialize requested while this attempt was in flight is never lost.
      if (!this.closing) {
        if (this.reinitRequested) {
          this.reinitRequested = false;
          this.resetBroadcastWatermark();
          void this.enqueueDaemonInitialize();
        } else if (shouldRetry) {
          this.scheduleInitRetry();
        }
      }
    }
  }

  initialize(): Promise<void> {
    this.initialized ??= this.start();
    return this.initialized;
  }

  private async start(): Promise<void> {
    const daemonRoute = await loadDaemonRoute();
    // Retry banners bypass chat commits. Defer the local import to avoid the
    // retry/session/chat-state initialization cycle, then observe state directly.
    const { subscribeTransientRetryActivity } =
      await import('../lib/transient-error-retry-service');
    if (this.closing) return;
    this.disposers.push(
      daemonRoute.subscribeForeignActivityEventsInDaemon(
        (projection): void => {
          this.emitProjection(projection);
        },
        {
          onSessionOpen: (session): void => {
            this.handleDaemonSessionOpen(session);
          },
          ...(this.streamReconnectInitialBackoffMs !== undefined
            ? {
                reconnectInitialBackoffMs: this.streamReconnectInitialBackoffMs,
              }
            : {}),
          ...(this.streamReconnectMaxBackoffMs !== undefined
            ? { reconnectMaxBackoffMs: this.streamReconnectMaxBackoffMs }
            : {}),
        },
      ),
    );
    this.disposers.push(
      subscribeForeignActivitySources((event): void => {
        if (this.closing) return;
        const generation = this.generation;
        void this.enqueue(async (): Promise<void> => {
          if (
            generation !== this.generation ||
            !this.daemonInitialized ||
            !foreignActivityEnabled()
          ) {
            return;
          }
          const result = await daemonRoute.syncForeignActivityInDaemon({
            kind: 'sourceUpdate',
            organizationProjectsAvailable: foreignActivityEnabled(),
            organizationIds: organizationIds(),
            event,
          });
          this.emitProjection(result.projection);
        });
      }),
    );
    this.disposers.push(
      subscribeTransientRetryActivity((...args): void => {
        if (this.closing) return;
        publishForeignChatRetryActivity(...args);
      }),
    );
    this.disposers.push(
      subscribeCanopyCloudAccountChanges((entry): void => {
        if (this.closing) return;
        this.adoptAccount(entry?.account?.id ?? '');
      }),
    );
    this.disposers.push(
      getWorkspaceContextService().subscribe((state): void => {
        if (this.closing) return;
        if (this.accountId === '') {
          this.recoverAccount();
        }
        if (!foreignActivityEnabled()) return;
        if (this.accountId === '') return;
        // Capture synchronously at the broadcast, before any metadata I/O. Events
        // queued after this callback belong after this authoritative snapshot.
        const snapshot =
          state.reason === 'switch' || state.reason === 'departed'
            ? foreignActivitySourceSnapshot()
            : undefined;
        const generation = this.generation;
        const orgIds = state.organizations.map((org) => org.id);
        void this.enqueue(async (): Promise<void> => {
          if (generation !== this.generation || !this.daemonInitialized) return;
          const result = await daemonRoute.syncForeignActivityInDaemon({
            kind: 'contextChange',
            accountId: this.accountId,
            accountStatus: 'ok',
            organizationProjectsAvailable: foreignActivityEnabled(),
            context: state.context,
            organizationIds: orgIds,
            reason: state.reason,
            ...(snapshot !== undefined ? { snapshot } : {}),
          });
          this.emitProjection(result.projection);
          if (result.savedOperations && result.savedOperations.length > 0) {
            await this.hydrate(result.savedOperations, result.generation);
          }
        });
      }),
    );

    await this.enqueueDaemonInitialize();
  }

  private adoptAccount(accountId: string): void {
    if (accountId === this.accountId) return;
    this.accountId = accountId;
    this.generation += 1;
    resetForeignActivitySources();
    const generation = this.generation;
    const contextState = getWorkspaceContextService().getState();
    const snapshot = foreignActivitySourceSnapshot();
    void this.enqueue(async (): Promise<void> => {
      if (generation !== this.generation || !this.daemonInitialized) return;
      const { syncForeignActivityInDaemon } = await loadDaemonRoute();
      const result = await syncForeignActivityInDaemon({
        kind: 'accountChange',
        accountId: this.accountId,
        organizationProjectsAvailable: foreignActivityEnabled(),
        context: contextState.context,
        organizationIds: contextState.organizations.map((org) => org.id),
        snapshot,
      });
      this.emitProjection(result.projection);
    });
  }

  private recoverAccount(): void {
    const generation = this.generation;
    void this.enqueue(async (): Promise<void> => {
      if (generation !== this.generation || this.accountId !== '') return;
      const account = await readCanopyCloudAccountWithStatus({ cache: false });
      if (generation !== this.generation || account.status !== 'ok') return;
      const accountId = account.entry?.account?.id ?? '';
      if (accountId === '') return;
      this.accountId = accountId;
      this.generation += 1;
      if (!this.daemonInitialized) return;
      const contextState = getWorkspaceContextService().getState();
      const { syncForeignActivityInDaemon } = await loadDaemonRoute();
      const result = await syncForeignActivityInDaemon({
        kind: 'contextChange',
        accountId: this.accountId,
        accountStatus: 'ok',
        organizationProjectsAvailable: foreignActivityEnabled(),
        context: contextState.context,
        organizationIds: contextState.organizations.map((org) => org.id),
        reason: 'account-change',
        snapshot: foreignActivitySourceSnapshot(),
      });
      this.emitProjection(result.projection);
      if (result.savedOperations && result.savedOperations.length > 0) {
        await this.hydrate(result.savedOperations, result.generation);
      }
    });
  }

  private async hydrate(
    saved: ForeignActivityOperation[],
    daemonGeneration: number,
  ): Promise<void> {
    const generation = this.generation;
    // Lazy local imports avoid a service/execution initialization cycle.
    const [
      { getAdmittedChatStateService },
      { getActivePipelineExecutionHandles },
      { listTrackedShellScripts },
    ] = await Promise.all([
      import('./chat-state-service'),
      import('../pipelines/pipeline-execution-registry'),
      import('../lib/script-runner'),
    ]);
    if (generation !== this.generation) return;
    const aliveOperations: CoreWorkspaceForeignActivitySourceOperation[] = [];
    const settledOperations: CoreWorkspaceForeignActivitySourceOperation[] = [];
    for (const operation of saved) {
      if (operation.source === 'chat' && operation.chatId !== undefined) {
        // CAN-9909 Z-STRT: once the daemon hosts chats main cannot read
        // this chat's state, so the saved chat operation is not retained.
        const chatState = getAdmittedChatStateService();
        if (!chatState) continue;
        const snapshot = await chatState.getState({
          projectId: operation.workspaceId,
          worktreeId: operation.worktreeId,
        });
        if (generation !== this.generation) return;
        const tab = snapshot.tabsFile.tabs.find(
          (candidate): boolean => candidate.id === operation.chatId,
        );
        const runtime = snapshot.runtimeByChatId[operation.chatId];
        const alive =
          runtime?.queuedMessageIds.includes(operation.operationId) ||
          (runtime?.activeTurn?.userMessageId === operation.operationId &&
            getAllActiveSessionInfos().some(
              (session): boolean =>
                session.projectId === operation.workspaceId &&
                session.worktreeId === operation.worktreeId &&
                session.chatId === operation.chatId &&
                session.turnActive,
            ));
        if (alive) {
          aliveOperations.push(toSourceOperation(operation));
          continue;
        }
        if (
          tab?.transcript !== undefined &&
          !(
            tab.transcript.hasOrdinaryActiveRows ??
            tab.transcript.hasActiveSidecar
          )
        ) {
          const resultToken = `${operation.operationId}:${tab.transcript.transcriptRevision}`;
          const savedRevision = Number(
            operation.resultToken?.slice(
              operation.resultToken.lastIndexOf(':') + 1,
            ) ?? 0,
          );
          // Active turns retain the previous turn's token; compare revisions,
          // not turn ids, to avoid treating an unchanged transcript as completion.
          if (
            !operation.active ||
            tab.transcript.transcriptRevision > savedRevision
          ) {
            settledOperations.push({
              ...toSourceOperation(operation),
              active: false,
              resultToken,
              unreadToken: tab.unread ? resultToken : null,
            });
          }
        }
      } else if (
        operation.source === 'pipeline' &&
        getActivePipelineExecutionHandles().some(
          (handle): boolean => handle.id === operation.operationId,
        )
      ) {
        aliveOperations.push(toSourceOperation(operation));
      } else if (
        operation.source === 'script' &&
        listTrackedShellScripts().some(
          (run): boolean => run.logRef?.runId === operation.operationId,
        )
      ) {
        aliveOperations.push(toSourceOperation(operation));
      }
    }
    if (generation !== this.generation) return;
    const { syncForeignActivityInDaemon } = await loadDaemonRoute();
    const result = await syncForeignActivityInDaemon({
      kind: 'reconcile',
      generation: daemonGeneration,
      organizationProjectsAvailable: foreignActivityEnabled(),
      organizationIds: organizationIds(),
      aliveOperations,
      settledOperations,
      hydratedSources: ['chat', 'pipeline', 'script'],
    });
    this.emitProjection(result.projection);
  }

  async getProjection(): Promise<ForeignActivityProjection> {
    await this.whenIdle();
    const { getForeignActivityInDaemon } = await loadDaemonRoute();
    return getForeignActivityInDaemon();
  }

  subscribe(
    listener: (projection: ForeignActivityProjection) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.clearInitRetryTimer();
    this.shutdownPromise ??= (async (): Promise<void> => {
      await this.initialized;
      await this.whenIdle();
      this.dispose();
    })();
    await this.shutdownPromise;
  }

  dispose(): void {
    this.closing = true;
    this.clearInitRetryTimer();
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
  }

  async whenIdle(): Promise<void> {
    await this.chain;
  }

  async stop(request: ForeignActivityStopRequest): Promise<void> {
    await this.whenIdle();
    const projection = await this.getProjection();
    if (!foreignActivityEnabled() || request.epoch !== projection.epoch) {
      throw new Error(FOREIGN_ACTIVITY_CHANGED_ERROR);
    }
    const target = request.target;
    const active = projection.groups.some((group) =>
      group.workspaces.some((workspace) =>
        workspace.stopTargets.some(
          (candidate): boolean =>
            candidate.source === target.source &&
            candidate.workspaceId === target.workspaceId &&
            candidate.worktreeId === target.worktreeId &&
            (candidate.chatId ?? candidate.operationId) ===
              (target.chatId ?? target.operationId) &&
            candidate.operationId === target.operationId,
        ),
      ),
    );
    if (!active) throw new Error(FOREIGN_ACTIVITY_INACTIVE_ERROR);
    // Use the exact existing execution controls; no new foreign execution authority.
    if (target.source === 'chat' && target.chatId !== undefined) {
      // Lazy local imports avoid the chat execution/service initialization cycle.
      const { getChatStateService } = await import('./chat-state-service');
      const chatTarget = {
        projectId: target.workspaceId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      };
      const snapshot = await getChatStateService().getState(chatTarget);
      let runtime = snapshot.runtimeByChatId[target.chatId];
      if (runtime?.queuedMessageIds.includes(target.operationId)) {
        const { dispatchCanonicalChatCommand } = await import('../ipc/chat');
        const receipt = await dispatchCanonicalChatCommand({
          schemaVersion: 1,
          commandId: randomUUID(),
          projectId: chatTarget.projectId,
          worktreeId: chatTarget.worktreeId,
          command: {
            type: 'chat.cancel_queued_message',
            chatId: chatTarget.chatId,
            queuedMessageId: target.operationId,
          },
        });
        if (receipt.outcome === 'rejected') {
          throw new Error(FOREIGN_ACTIVITY_BUSY_ERROR);
        }
        if (
          receipt.outcome === 'applied' ||
          receipt.outcome === 'already_applied'
        ) {
          return;
        }
        // Dispatch can move the queued message into an active turn during cancel.
        const latest = await getChatStateService().getState(chatTarget);
        runtime = latest.runtimeByChatId[target.chatId];
      }
      if (runtime?.activeTurn?.userMessageId === target.operationId) {
        const { stopChatTurn } = await import('../lib/chat-turn-stop');
        await stopChatTurn(chatTarget);
      } else {
        const { subscribeTransientRetryActivity } =
          await import('../lib/transient-error-retry-service');
        // Replay the live retry state, including retries awaiting dispatch.
        // The source adapter keeps retries under the latest original chat turn.
        const originalTurn = foreignActivitySourceSnapshot()
          .operations.reverse()
          .find(
            (operation): boolean =>
              operation.source === 'chat' &&
              operation.workspaceId === target.workspaceId &&
              operation.worktreeId === target.worktreeId &&
              operation.chatId === target.chatId,
          );
        let matchingRetry = false;
        const unsubscribe = subscribeTransientRetryActivity(
          (retry, isActive, retryUserMessageId): void => {
            if (
              isActive &&
              retry.projectId === target.workspaceId &&
              retry.worktreeId === target.worktreeId &&
              retry.chatId === target.chatId &&
              (originalTurn?.operationId === target.operationId ||
                retryUserMessageId === target.operationId)
            ) {
              matchingRetry = true;
            }
          },
        );
        unsubscribe();
        if (!matchingRetry) throw new Error(FOREIGN_ACTIVITY_INACTIVE_ERROR);
        const { stopChatTurn } = await import('../lib/chat-turn-stop');
        await stopChatTurn(chatTarget);
      }
    } else if (target.source === 'pipeline') {
      const { getActiveExecutionHandle } =
        await import('../pipelines/pipeline-execution-registry');
      const handle = getActiveExecutionHandle(target.operationId);
      if (handle !== undefined) {
        await handle.cancel();
      } else {
        const { listQueuedHookPipelines, cancelQueuedHookPipeline } =
          await import('../lib/hook-pipeline');
        const queued = listQueuedHookPipelines().find(
          (invocation): boolean =>
            invocation.executionId === target.operationId &&
            invocation.projectId === target.workspaceId &&
            invocation.worktreeId === target.worktreeId,
        );
        if (queued === undefined) {
          throw new Error(FOREIGN_ACTIVITY_INACTIVE_ERROR);
        }
        if (!(await cancelQueuedHookPipeline(queued.queueId))) {
          throw new Error(FOREIGN_ACTIVITY_BUSY_ERROR);
        }
      }
    } else if (target.source === 'script') {
      const { listTrackedShellScripts, stopTrackedShellScriptRun } =
        await import('../lib/script-runner');
      const run = listTrackedShellScripts().find(
        (script): boolean =>
          script.logRef?.runId === target.operationId &&
          script.projectId === target.workspaceId &&
          script.worktreeId === target.worktreeId,
      );
      if (run?.logRef === undefined) {
        throw new Error(FOREIGN_ACTIVITY_INACTIVE_ERROR);
      }
      await stopTrackedShellScriptRun({ ...run, logRef: run.logRef });
    }
  }
}

let singleton: ForeignActivityCarryoverService | undefined;
export function getForeignActivityCarryoverService(): ForeignActivityCarryoverService {
  singleton ??= new ForeignActivityCarryoverService();
  return singleton;
}
