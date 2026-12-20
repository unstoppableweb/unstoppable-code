import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createDefaultBotRecord,
  parseRegistryFile,
  withBotFileLock,
} from '@canopy/core-runtime/node/bots/registry-store';
import {
  createDaemonHookQueue,
  type DaemonHookHostActions,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import {
  createWatcherStoreModule,
  type WatcherBotFenceCheckResult,
  type WatcherControlHost,
  type WatcherSchedulerHost,
  type WatcherStore,
} from '@canopy/core-runtime/node/initiated-work/watcher-store';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import { PipelineOwnerScopeFullError } from '@canopy/core-runtime/node/pipeline/execution/host-requests';
import type {
  OperationService,
  OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutName } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WatcherAgentOwnerOutcome,
  type WatcherReport,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import type { DaemonBotsCoreBundle } from './bots';
import { desktopSharedWorkspaceConfigNormalizer } from './canopy-json-source';

/**
 * `core.initiatedWork.chatClaim.*` and `core.initiatedWork.queue.*` over the
 * daemon's operation ledger (CAN-9909 H2 Part A): the daemon writes the hook
 * queue files and registers the three child kinds itself. The checkout is
 * read from the workspace manifest only to accept legacy saved paths.
 * `hostActions` lets the daemon's hook runner ask the owner to launch a chat
 * or workflow action (CAN-9913 H1).
 */
export function createDaemonHookQueueModule(options: {
  readonly canonicalDataRoot: string;
  readonly operations: OperationServicePort &
    Pick<OperationService, 'cancelQueuedPipeline'>;
}): { module: RuntimeModule; hostActions: DaemonHookHostActions } {
  const workspaces = join(options.canonicalDataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspaces,
    store: { read: readNodeW5File },
  }).manifest();
  return createDaemonHookQueue({
    dataRoot: options.canonicalDataRoot,
    operations: options.operations,
    checkoutDir: async (workspaceId, worktreeId) => {
      const { config } =
        desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(
          await manifests.read(workspaceId),
        );
      return join(
        workspaces,
        workspaceId,
        worktreeCheckoutRootOfManifest(config),
        worktreeCheckoutName(workspaceId, worktreeId),
      );
    },
    onError: (error, context): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message: 'hook queue failure', context, error: error instanceof Error ? error.name : 'unknown' })}\n`,
      );
    },
  });
}

type WatcherOwner = Pick<
  PipelineOwnerChannel,
  'broker' | 'ownerSubscribed' | 'onOwnerChange' | 'onOwnerEpochEnd'
>;

/** CAN-9910 advwatch S3: owner channel adapter for `owner.watcher.scheduler.tick`. */
export function createWatcherSchedulerHost(
  owner: WatcherOwner,
  deadlineMs = 120_000,
): WatcherSchedulerHost {
  const action = 'owner.watcher.scheduler.tick';
  const rev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action];
  const { broker, ownerSubscribed: isSub } = owner;
  const serves = (): boolean => isSub() && broker.servesOwner(action, rev);
  return {
    presence: () =>
      !isSub() ? 'detached' : serves() ? 'attached' : 'unserved',
    onPresenceChange(fn) {
      let live = true;
      const fire = (): void => void (live && fn());
      const offC = owner.onOwnerChange(fire);
      const onE = (r: boolean): void =>
        void (fire(), r && queueMicrotask(fire));
      const offE = owner.onOwnerEpochEnd(onE);
      return (): void => ((live = false), offC(), offE());
    },
    async tick({ watcherIds, revision }, sig) {
      if (sig.aborted)
        throw sig.reason instanceof Error
          ? sig.reason
          : new DOMException('Aborted', 'AbortError');
      if (!serves()) throw new PipelineHostUnavailableError();
      const req: Parameters<typeof broker.raiseOwner>[0] = {
        requestId: randomUUID(),
        executionId: 'core:watchers',
        jobId: '_tick',
        stepId: '_tick',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request: { action, watcherIds: [...watcherIds], revision },
      };
      const bound = AbortSignal.any([sig, AbortSignal.timeout(deadlineMs)]);
      const onErr = (e: unknown): never => {
        throw sig.aborted || serves() ? e : new PipelineHostUnavailableError();
      };
      const { result } = await broker.raiseOwner(req, bound).catch(onErr);
      const val = result.status === 'owner' ? result.value : null;
      if (val?.kind !== 'watcher.scheduler.tick')
        throw new Error(`Desktop owner failed request ${action}.`);
      const { status, nextCheckInMs } = val;
      return { status, ...(nextCheckInMs !== undefined && { nextCheckInMs }) };
    },
  };
}

type WatcherControlOwnerAction =
  | 'owner.watcher.agent.list'
  | 'owner.watcher.agent.create'
  | 'owner.watcher.agent.delete'
  | 'owner.watcher.firingHold.set'
  | 'owner.watcher.firingHold.release'
  | 'owner.watcher.delivery.acknowledge';

function watcherOwnerUnavailable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.initiatedWork.watcher.unavailable',
      message: 'The desktop watcher owner is not connected.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function watcherOperationCancelled(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'cancelled',
      message: 'The watcher operation was cancelled.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function watcherOutcomeUnknown(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: CANOPY_OUTCOME_UNKNOWN_CODE,
      message:
        'The watcher mutation outcome is unknown because the desktop owner did not settle before cancellation, timeout, or owner disconnect.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function unwrapWatcherAgentOutcome(
  outcome: WatcherAgentOwnerOutcome,
): WatcherReport {
  if (outcome.status === 'ok') return outcome.report;
  throw new CanopyOperationError({
    kind: outcome.kind,
    ...(outcome.code ? { code: outcome.code } : {}),
    message: outcome.message,
    retry: { kind: 'never' },
  });
}

/**
 * CAN-9910: owner channel adapter for `core.initiatedWork.watcher.{list,create,delete}`,
 * `firingHold.{set,release}`, and `delivery.acknowledge` in scope `core:watchers`.
 */
export function createWatcherControlHost(
  owner: WatcherOwner,
  deadlineMs = 60_000,
): WatcherControlHost {
  const { broker, ownerSubscribed: isSub } = owner;
  const serves = (action: WatcherControlOwnerAction): boolean =>
    isSub() &&
    broker.servesOwner(action, WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action]);

  async function raiseWatcherOwner(
    request: Extract<
      WorkerPipelineOwnerRequest,
      { action: WatcherControlOwnerAction }
    >,
    signal: AbortSignal,
    options?: {
      readonly mutating?: boolean;
      readonly markDispatched?: () => void;
    },
  ): Promise<WorkerPipelineOwnerResult> {
    if (signal.aborted) {
      throw watcherOperationCancelled(signal.reason);
    }
    if (!serves(request.action)) {
      throw watcherOwnerUnavailable();
    }
    const envelope: Parameters<typeof broker.raiseOwner>[0] = {
      requestId: randomUUID(),
      executionId: 'core:watchers',
      jobId: '_control',
      stepId: '_control',
      childExecutionId: null,
      attempt: 0,
      iteration: 0,
      owner: null,
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      request,
    };
    const ownerEpochAbort = new AbortController();
    const offEpoch = owner.onOwnerEpochEnd(() => {
      ownerEpochAbort.abort(
        new Error('The desktop watcher owner epoch ended.'),
      );
    });
    if (!serves(request.action)) {
      offEpoch();
      throw watcherOwnerUnavailable();
    }
    const timeoutSignal = AbortSignal.timeout(deadlineMs);
    const bound = AbortSignal.any([
      signal,
      timeoutSignal,
      ownerEpochAbort.signal,
    ]);
    let settlement: Awaited<ReturnType<typeof broker.raiseOwner>>;
    try {
      const pending = broker.raiseOwner(envelope, bound);
      options?.markDispatched?.();
      settlement = await pending;
    } catch (error) {
      if (error instanceof PipelineOwnerScopeFullError) {
        throw new CanopyOperationError(
          {
            kind: 'resource_exhausted',
            message:
              'The desktop watcher owner request queue is full. Retry after in-flight requests finish.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      if (
        error instanceof PipelineHostUnavailableError &&
        !ownerEpochAbort.signal.aborted
      ) {
        throw watcherOwnerUnavailable(error);
      }
      if (
        options?.mutating &&
        (signal.aborted ||
          timeoutSignal.aborted ||
          ownerEpochAbort.signal.aborted)
      ) {
        throw watcherOutcomeUnknown(error);
      }
      if (signal.aborted) {
        throw watcherOperationCancelled(error);
      }
      if (
        ownerEpochAbort.signal.aborted ||
        error instanceof PipelineHostUnavailableError ||
        !serves(request.action)
      ) {
        throw watcherOwnerUnavailable(error);
      }
      if (timeoutSignal.aborted) {
        throw new CanopyOperationError(
          {
            kind: 'deadline_exceeded',
            message:
              'The desktop watcher owner did not respond before the deadline.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      throw error;
    } finally {
      offEpoch();
    }
    if (settlement.result.status !== 'owner') {
      const message =
        settlement.result.status === 'failure' && settlement.result.message
          ? settlement.result.message
          : `Desktop owner failed request ${request.action}.`;
      throw new CanopyOperationError({
        kind: 'internal',
        message,
        retry: { kind: 'never' },
      });
    }
    return settlement.result.value;
  }

  function unexpectedAnswer(action: WatcherControlOwnerAction): never {
    throw new CanopyOperationError({
      kind: 'internal',
      message: `Unexpected desktop owner response for ${action}.`,
      retry: { kind: 'never' },
    });
  }

  return {
    listWatchers: async (params, signal) => {
      const value = await raiseWatcherOwner(
        {
          action: 'owner.watcher.agent.list',
          recipient: params.recipient,
          searchJson: JSON.stringify(params.search),
        },
        signal,
      );
      if (value.kind !== 'watcher.agent.list') {
        unexpectedAnswer('owner.watcher.agent.list');
      }
      return unwrapWatcherAgentOutcome(value.outcome);
    },
    createWatchers: async (params, signal, markDispatched) => {
      const request =
        params.request.kind === 'setup'
          ? {
              kind: 'setup' as const,
              inputJson: JSON.stringify(params.request.input),
            }
          : params.request.kind === 'github'
            ? {
                kind: 'github' as const,
                inputJson: JSON.stringify(params.request.input),
                ...(params.request.repoId !== undefined
                  ? { repoId: params.request.repoId }
                  : {}),
              }
            : params.request;
      const value = await raiseWatcherOwner(
        {
          action: 'owner.watcher.agent.create',
          recipient: params.recipient,
          request,
          ...(params.createdBy !== undefined
            ? { createdBy: params.createdBy }
            : {}),
          chatTurn: params.chatTurn === true,
        },
        signal,
        { mutating: true, markDispatched },
      );
      if (value.kind !== 'watcher.agent.create') {
        unexpectedAnswer('owner.watcher.agent.create');
      }
      return unwrapWatcherAgentOutcome(value.outcome);
    },
    deleteWatchers: async (params, signal, markDispatched) => {
      const value = await raiseWatcherOwner(
        {
          action: 'owner.watcher.agent.delete',
          recipient: params.recipient,
          watcherIds: [...params.watcherIds],
        },
        signal,
        { mutating: true, markDispatched },
      );
      if (value.kind !== 'watcher.agent.delete') {
        unexpectedAnswer('owner.watcher.agent.delete');
      }
      return unwrapWatcherAgentOutcome(value.outcome);
    },
    setFiringHold: async (params, signal) => {
      const value = await raiseWatcherOwner(
        {
          action: 'owner.watcher.firingHold.set',
          scope: params.scope,
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          chatId: params.chatId,
        },
        signal,
      );
      if (value.kind !== 'watcher.firingHold.set') {
        unexpectedAnswer('owner.watcher.firingHold.set');
      }
    },
    releaseFiringHold: async (params, signal) => {
      const value = await raiseWatcherOwner(
        {
          action: 'owner.watcher.firingHold.release',
          scope: params.scope,
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          chatId: params.chatId,
        },
        signal,
      );
      if (value.kind !== 'watcher.firingHold.release') {
        unexpectedAnswer('owner.watcher.firingHold.release');
      }
    },
    acknowledgeDelivery: async (params, signal) => {
      const value = await raiseWatcherOwner(
        {
          action: 'owner.watcher.delivery.acknowledge',
          watcherId: params.watcherId,
          deliveryId: params.deliveryId,
          ...(params.stage !== undefined ? { stage: params.stage } : {}),
          ok: params.ok,
          ...(params.error !== undefined ? { error: params.error } : {}),
        },
        signal,
      );
      if (value.kind !== 'watcher.delivery.acknowledge') {
        unexpectedAnswer('owner.watcher.delivery.acknowledge');
      }
      return { acknowledged: value.acknowledged };
    },
    onOwnerDetach: (fn) => {
      let live = true;
      const offChange = owner.onOwnerChange(() => {
        if (live && !isSub()) fn();
      });
      const offEpoch = owner.onOwnerEpochEnd(() => {
        if (live) fn();
      });
      return (): void => {
        live = false;
        offChange();
        offEpoch();
      };
    },
  };
}

/**
 * Sole writer of `<dataRoot>/app-advisor-watchers.json` and
 * `<dataRoot>/app-advisor-watchers-canonical.json` (CAN-9910 advwatch S2).
 * Verifies cross-process Q2 Bot fences against the daemon's own Bots registry
 * and Labs gate immediately before each atomic rename.
 */
export function createDaemonWatcherStoreModule(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly owner?: WatcherOwner;
}): { readonly module: RuntimeModule; readonly store: WatcherStore } {
  const botsFilePath = join(options.canonicalDataRoot, 'bots.json');
  const host = options.owner && createWatcherSchedulerHost(options.owner);
  const controlHost = options.owner && createWatcherControlHost(options.owner);
  return createWatcherStoreModule({
    dataRoot: options.canonicalDataRoot,
    platform: options.os,
    ...(host && { scheduler: { host } }),
    ...(controlHost && { controlHost }),
    flushDirectory: async (directoryPath) => {
      await flushDirectory(directoryPath, { os: options.os });
    },
    withBotFenceLock: (fences, runUnderFence) =>
      withBotFileLock(botsFilePath, async () => {
        const evaluate = async (): Promise<WatcherBotFenceCheckResult> => {
          const needsGateOrRegistry = fences.some(
            (fence) =>
              fence.botId !== APP_ADVISOR_BOT_ID || fence.primary !== undefined,
          );
          if (!needsGateOrRegistry) return { status: 'ok' };
          let gateState: 'enabled' | 'disabled' | 'unavailable';
          try {
            gateState = options.botsBundle.gate.refreshState
              ? await options.botsBundle.gate.refreshState()
              : (await options.botsBundle.gate.refresh())
                ? 'enabled'
                : 'disabled';
          } catch {
            return {
              status: 'unavailable',
              message: 'Bot experiment state could not be read.',
            };
          }
          if (gateState === 'unavailable') {
            return {
              status: 'unavailable',
              message: 'Bot experiment state is unavailable.',
            };
          }
          if (gateState !== 'enabled') {
            return { status: 'mismatch', failed: fences };
          }
          let raw: string | null;
          try {
            raw = await readFile(botsFilePath, 'utf8');
          } catch (error: unknown) {
            if (
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'ENOENT'
            ) {
              raw = null;
            } else {
              return {
                status: 'unavailable',
                message: 'Bot registry could not be read.',
              };
            }
          }
          const records = new Map<
            string,
            ReturnType<typeof createDefaultBotRecord>
          >();
          if (raw === null) {
            const defaultBot = createDefaultBotRecord();
            records.set(defaultBot.botId, defaultBot);
          } else {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(raw);
            } catch {
              return {
                status: 'unavailable',
                message: 'Bot registry is unreadable.',
              };
            }
            const parsed = parseRegistryFile(parsedJson);
            if (parsed.kind !== 'valid') {
              return {
                status: 'unavailable',
                message: 'Bot registry is unreadable.',
              };
            }
            for (const record of parsed.records) {
              records.set(record.botId, record);
            }
            if (!records.has(APP_ADVISOR_BOT_ID)) {
              const defaultBot = createDefaultBotRecord();
              records.set(defaultBot.botId, defaultBot);
            }
          }
          const failed = [];
          for (const fence of fences) {
            if (!isBotId(fence.botId)) {
              failed.push(fence);
              continue;
            }
            if (
              fence.botId === APP_ADVISOR_BOT_ID &&
              fence.primary === undefined
            ) {
              continue;
            }
            const record = records.get(fence.botId);
            if (!record) {
              failed.push(fence);
              continue;
            }
            if (
              fence.botId !== APP_ADVISOR_BOT_ID &&
              (record.kind !== 'custom' || !isBotLive(record))
            ) {
              failed.push(fence);
              continue;
            }
            if (
              fence.primary !== undefined &&
              (record.primaryChatId !== fence.primary.chatId ||
                record.primaryRevision !== fence.primary.revision)
            ) {
              failed.push(fence);
            }
          }
          return failed.length > 0
            ? { status: 'mismatch', failed }
            : { status: 'ok' };
        };
        return runUnderFence(await evaluate());
      }),
  });
}
