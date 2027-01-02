import { CanopyOperationError } from '@canopy/core-runtime';
import {
  IPC_CHANNELS,
  type AppAdvisorWatcherChatFiringHoldRequest,
  type AppAdvisorWatcherCreateRequest,
  type AppAdvisorWatcherDeleteRequest,
  type AppAdvisorWatcherDestination,
  type AppAdvisorWatcherSummary,
  type AppAdvisorWatcherUpdateRequest,
  type SetupAppAdvisorWatchersResult,
} from '@canopy/desktop-shared/types';
import { sendToWindow } from '../lib/window-send';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { registerIpcHandler } from './register';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { pairedTaskPushOpen } from '../remote-control/host/paired-chat-access';
import type { WindowAccessors } from './index';
import {
  canonicalizeChatFiringHoldRequest,
  getAppAdvisorWatcherService,
} from '../app-advisor/watchers';
import {
  executeDesktopWatcherAgentCreate,
  executeDesktopWatcherAgentDelete,
  executeDesktopWatcherAgentList,
} from '../canopy-runtime/core-watcher-adapter';
import {
  acknowledgeWatcherMessageDeliveryInDaemon,
  holdWatcherFiringInDaemon,
  releaseWatcherFiringInDaemon,
  serveWatcherControlRequests,
} from '../lib/daemon-watcher-store-route';
import { deliverWatcherMessageToChat } from '../services/watcher-chat-delivery';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateStringId(value: unknown, label: string): void {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${label}: must be a string`);
  }
  validateId(value, label);
}

function validateDestination(value: unknown, label: string): void {
  if (!isRecord(value)) {
    throw new Error(`${label} is required.`);
  }
  validateStringId(value.projectId, `${label}.projectId`);
  validateStringId(value.worktreeId, `${label}.worktreeId`);
  validateStringId(value.chatId, `${label}.chatId`);
}

function validateWatcherTarget(value: unknown): void {
  if (!isRecord(value)) {
    throw new Error('watcher.target is required.');
  }
  switch (value.kind) {
    case 'worktree_chat':
      validateStringId(value.projectId, 'watcher.target.projectId');
      validateStringId(value.worktreeId, 'watcher.target.worktreeId');
      validateStringId(value.chatId, 'watcher.target.chatId');
      break;
    case 'standalone_chat':
      validateStringId(value.projectId, 'watcher.target.projectId');
      validateStringId(value.chatId, 'watcher.target.chatId');
      break;
    case 'worktree_chat_scope':
      validateStringId(value.projectId, 'watcher.target.projectId');
      validateStringId(value.worktreeId, 'watcher.target.worktreeId');
      break;
    case 'standalone_chat_project':
      validateStringId(value.projectId, 'watcher.target.projectId');
      break;
    case 'worktree_pipeline':
      validateStringId(value.projectId, 'watcher.target.projectId');
      validateStringId(value.worktreeId, 'watcher.target.worktreeId');
      if (value.executionId !== undefined) {
        validateStringId(value.executionId, 'watcher.target.executionId');
      }
      break;
    case 'worktree_hook':
      validateStringId(value.projectId, 'watcher.target.projectId');
      validateStringId(value.worktreeId, 'watcher.target.worktreeId');
      if (value.repoId !== undefined) {
        if (typeof value.repoId !== 'string') {
          throw new Error('Invalid watcher.target.repoId: must be a string');
        }
        validateOptionalRepoId(value.repoId, 'watcher.target.repoId');
      }
      break;
    default:
      throw new Error('Invalid watcher.target.kind.');
  }
}

function validateHoldRequest(value: unknown): void {
  if (!isRecord(value)) {
    throw new Error('Watcher hold request is required.');
  }
  if (value.scope !== 'worktree' && value.scope !== 'standalone') {
    throw new Error('Invalid scope.');
  }
  validateStringId(value.projectId, 'projectId');
  validateStringId(value.worktreeId, 'worktreeId');
  validateStringId(value.chatId, 'chatId');
}

function isDefiniteHoldNotAppliedError(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, code } = error.payload;
  if (
    kind === 'invalid_argument' ||
    kind === 'permission_denied' ||
    kind === 'not_found' ||
    kind === 'resource_exhausted' ||
    kind === 'conflict'
  ) {
    return true;
  }
  return (
    kind === 'failed_precondition' &&
    code !== 'core.initiatedWork.watcher.unavailable'
  );
}

const LOCAL_RELEASE_QUEUE_FULL_CODE =
  'core.initiatedWork.watcher.release_queue_full';

function isPermanentNonRetryableReleaseError(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, code } = error.payload;
  if (
    kind === 'invalid_argument' ||
    kind === 'permission_denied' ||
    kind === 'not_found' ||
    kind === 'conflict' ||
    kind === 'internal'
  ) {
    return true;
  }
  return (
    kind === 'failed_precondition' &&
    code !== 'core.initiatedWork.watcher.unavailable'
  );
}

function isLocalReleaseQueueFullError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'resource_exhausted' &&
    error.payload.code === LOCAL_RELEASE_QUEUE_FULL_CODE
  );
}

export function registerAppAdvisorWatcherHandlers(
  accessors: WindowAccessors,
): void {
  const service = getAppAdvisorWatcherService();

  serveWatcherControlRequests({
    listWatchers: (req, sig) => executeDesktopWatcherAgentList(req, sig),
    createWatchers: (req, sig) => executeDesktopWatcherAgentCreate(req, sig),
    deleteWatchers: (req, sig) => executeDesktopWatcherAgentDelete(req, sig),
    setFiringHold: (req) => {
      service.holdChatFiring(req);
    },
    releaseFiringHold: (req) => service.releaseChatFiring(req),
    acknowledgeDelivery: (req) => ({
      acknowledged: service.acknowledgeWatcherMessageDelivery(
        req.watcherId,
        req.deliveryId,
        {
          stage: req.stage,
          ok: req.ok,
          error: req.error,
        },
      ),
    }),
    hasPendingDelivery: (watcherId, deliveryId) =>
      service.hasPendingWatcherMessageDelivery(watcherId, deliveryId),
    getPendingDeliveryToken: (watcherId, deliveryId) =>
      service.getPendingWatcherMessageDeliveryToken(watcherId, deliveryId),
  });

  service.configure(
    {
      getMainWindow: accessors.getMainWindow,
      getAppAdvisorWindow: accessors.getAppAdvisorWindow,
      ensureAppAdvisorWindow: accessors.ensureAppAdvisorWindow,
      sendAppAdvisorWindowCommand: accessors.sendAppAdvisorWindowCommand,
      sendChatWindowCommand: accessors.sendChatWindowCommand,
      deliverWatcherMessage: deliverWatcherMessageToChat,
      onChange: (watchers: AppAdvisorWatcherSummary[]) => {
        sendToWindow(
          accessors.getMainWindow(),
          IPC_CHANNELS.appAdvisorWatchersChanged,
          watchers,
        );
        sendToWindow(
          accessors.getAppAdvisorWindow(),
          IPC_CHANNELS.appAdvisorWatchersChanged,
          watchers,
        );
      },
    },
    { deferStartupRecovery: true },
  );

  const shownTo = (
    sender: { readonly id: number },
    watchers: AppAdvisorWatcherSummary[],
  ): AppAdvisorWatcherSummary[] =>
    isRemoteBridgeSender(sender)
      ? watchers.filter(pairedTaskPushOpen)
      : watchers;
  const closedToSender = async (
    sender: { readonly id: number },
    watcherId: string,
  ): Promise<boolean> =>
    isRemoteBridgeSender(sender) &&
    (await service.list(undefined, 'other', 'waiting')).some(
      (watcher) => watcher.id === watcherId && !pairedTaskPushOpen(watcher),
    );

  registerIpcHandler<
    [
      | {
          destinationChatId?: string;
          destination?: AppAdvisorWatcherDestination;
        }
      | undefined,
    ],
    AppAdvisorWatcherSummary[]
  >(IPC_CHANNELS.appAdvisorWatchersList, async (event, request) =>
    shownTo(
      event.sender,
      await service.list(
        request?.destination ?? request?.destinationChatId,
        'other',
        'waiting',
      ),
    ),
  );

  registerIpcHandler<[], AppAdvisorWatcherSummary[]>(
    IPC_CHANNELS.appAdvisorWatchersCompletedList,
    async (event) => shownTo(event.sender, await service.listCompleted()),
  );

  registerIpcHandler<
    [AppAdvisorWatcherDeleteRequest | { watcherId: string }],
    { ok: true } | { ok: false; error: string }
  >(IPC_CHANNELS.appAdvisorWatcherDelete, async (event, request) => {
    const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
    try {
      assertCanRemove?.();
      if (!request || typeof request !== 'object') {
        return { ok: false, error: 'Watcher delete request is required.' };
      }
      validateId(request.watcherId, 'watcherId');
      if (await closedToSender(event.sender, request.watcherId))
        return {
          ok: false,
          error: 'Watcher not found or currently firing.',
        };
      const deleted = await service.deleteWatcher(request.watcherId, {
        notifySubscriber:
          'notifySubscriber' in request && request.notifySubscriber === true,
        ...(assertCanRemove && { assertCanRemove }),
      });
      return deleted
        ? { ok: true }
        : { ok: false, error: 'Watcher not found or currently firing.' };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  registerIpcHandler<
    [AppAdvisorWatcherCreateRequest],
    SetupAppAdvisorWatchersResult
  >(IPC_CHANNELS.appAdvisorWatcherCreate, async (_event, request) => {
    if (!request || typeof request !== 'object' || !request.watcher) {
      return { ok: false, error: 'Watcher create request is required.' };
    }
    const { destination, watcher } = request;
    try {
      validateDestination(destination, 'destination');
      validateWatcherTarget(watcher.target);
      if (
        watcher.followUpInstruction !== undefined &&
        typeof watcher.followUpInstruction !== 'string'
      ) {
        return {
          ok: false,
          error: 'Invalid watcher.followUpInstruction: must be a string',
        };
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return service.setup(
      { watchers: [watcher] },
      {
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        ...(destination.chatTitle !== undefined
          ? { chatTitle: destination.chatTitle }
          : {}),
      },
    );
  });

  registerIpcHandler<
    [AppAdvisorWatcherUpdateRequest],
    { ok: true } | { ok: false; error: string }
  >(IPC_CHANNELS.appAdvisorWatcherUpdate, async (event, request) => {
    try {
      if (!request || typeof request !== 'object') {
        return { ok: false, error: 'Watcher update request is required.' };
      }
      validateId(request.watcherId, 'watcherId');
      if (
        request.followUpInstruction !== undefined &&
        typeof request.followUpInstruction !== 'string'
      ) {
        return {
          ok: false,
          error: 'Invalid followUpInstruction: must be a string',
        };
      }
      if (await closedToSender(event.sender, request.watcherId))
        return { ok: false, error: 'Watcher not found.' };
      return await service.updateWatcherFollowUp(
        request.watcherId,
        request.followUpInstruction,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  type HoldOwnerId = number | 'anonymous';
  interface OwnerHoldEntry {
    readonly target: AppAdvisorWatcherChatFiringHoldRequest;
    readonly seq: number;
    releasing: boolean;
  }

  const MAX_HOLDS_PER_WINDOW = 64;
  const MAX_TRACKED_HOLD_TARGETS = 512;
  const TEARDOWN_RETRY_MS = 1_000;
  let holdOwnerSeq = 0;
  const holdsByOwner = new Map<HoldOwnerId, Map<string, OwnerHoldEntry>>();
  const ownersByTarget = new Map<string, Set<HoldOwnerId>>();
  const deadOwners = new Set<number>();
  const registeredDestroyedSenders = new Set<number>();
  const teardownRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const holdTargetKey = (
    target: AppAdvisorWatcherChatFiringHoldRequest,
  ): string =>
    JSON.stringify([
      target.scope,
      target.projectId,
      target.worktreeId,
      target.chatId,
    ]);

  const clearTeardownTimer = (key: string): void => {
    const timer = teardownRetryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      teardownRetryTimers.delete(key);
    }
  };

  const removeOwnerHold = (
    ownerId: HoldOwnerId,
    key: string,
    expectedSeq?: number,
  ): boolean => {
    const ownerHolds = holdsByOwner.get(ownerId);
    if (!ownerHolds) return false;
    const entry = ownerHolds.get(key);
    if (!entry) return false;
    if (expectedSeq !== undefined && entry.seq !== expectedSeq) return false;
    ownerHolds.delete(key);
    if (ownerHolds.size === 0) {
      holdsByOwner.delete(ownerId);
      if (typeof ownerId === 'number' && deadOwners.has(ownerId)) {
        deadOwners.delete(ownerId);
        registeredDestroyedSenders.delete(ownerId);
      }
    }
    const owners = ownersByTarget.get(key);
    if (owners) {
      owners.delete(ownerId);
      if (owners.size === 0) {
        ownersByTarget.delete(key);
        clearTeardownTimer(key);
      }
    }
    return true;
  };

  const liveOtherOwnersExist = (
    key: string,
    excludingOwnerId: HoldOwnerId,
  ): boolean => {
    const owners = ownersByTarget.get(key);
    if (!owners) return false;
    for (const candidate of owners) {
      if (candidate === excludingOwnerId) continue;
      if (typeof candidate === 'number' && deadOwners.has(candidate)) continue;
      if (holdsByOwner.get(candidate)?.get(key)?.releasing === true) continue;
      return true;
    }
    return false;
  };

  const purgeInactiveOwnersForTarget = (
    key: string,
    excludingOwnerId?: HoldOwnerId,
  ): void => {
    const owners = ownersByTarget.get(key);
    if (!owners) return;
    for (const candidate of Array.from(owners)) {
      if (candidate === excludingOwnerId) continue;
      const isDead = typeof candidate === 'number' && deadOwners.has(candidate);
      const isReleasing =
        holdsByOwner.get(candidate)?.get(key)?.releasing === true;
      if (isDead || isReleasing) {
        removeOwnerHold(candidate, key);
      }
    }
  };

  const addOwnerHold = (
    ownerId: HoldOwnerId,
    key: string,
    target: AppAdvisorWatcherChatFiringHoldRequest,
  ): OwnerHoldEntry => {
    let ownerHolds = holdsByOwner.get(ownerId);
    if (!ownerHolds) {
      ownerHolds = new Map();
      holdsByOwner.set(ownerId, ownerHolds);
    }
    const entry: OwnerHoldEntry = {
      target,
      seq: ++holdOwnerSeq,
      releasing: false,
    };
    ownerHolds.set(key, entry);
    let owners = ownersByTarget.get(key);
    if (!owners) {
      owners = new Set();
      ownersByTarget.set(key, owners);
    }
    owners.add(ownerId);
    return entry;
  };

  const scheduleTeardownRelease = (
    senderId: number,
    key: string,
    entry: OwnerHoldEntry,
  ): void => {
    if (liveOtherOwnersExist(key, senderId)) {
      removeOwnerHold(senderId, key, entry.seq);
      return;
    }
    clearTeardownTimer(key);
    const onSettled = (): void => {
      removeOwnerHold(senderId, key, entry.seq);
    };
    void releaseWatcherFiringInDaemon(entry.target, undefined, onSettled).then(
      () => {
        if (!liveOtherOwnersExist(key, senderId)) {
          removeOwnerHold(senderId, key, entry.seq);
        }
      },
      (error: unknown) => {
        if (liveOtherOwnersExist(key, senderId)) {
          removeOwnerHold(senderId, key, entry.seq);
          return;
        }
        if (isPermanentNonRetryableReleaseError(error)) {
          removeOwnerHold(senderId, key, entry.seq);
          return;
        }
        if (isLocalReleaseQueueFullError(error)) {
          if (
            holdsByOwner.get(senderId)?.get(key)?.seq === entry.seq &&
            !teardownRetryTimers.has(key)
          ) {
            const timer = setTimeout(() => {
              teardownRetryTimers.delete(key);
              const current = holdsByOwner.get(senderId)?.get(key);
              if (!current || current.seq !== entry.seq) return;
              scheduleTeardownRelease(senderId, key, current);
            }, TEARDOWN_RETRY_MS);
            timer.unref?.();
            teardownRetryTimers.set(key, timer);
          }
        }
      },
    );
  };

  const teardownSenderHolds = (senderId: number): void => {
    deadOwners.add(senderId);
    const remaining = holdsByOwner.get(senderId);
    if (!remaining || remaining.size === 0) {
      deadOwners.delete(senderId);
      registeredDestroyedSenders.delete(senderId);
      return;
    }
    for (const [key, entry] of Array.from(remaining.entries())) {
      scheduleTeardownRelease(senderId, key, entry);
    }
  };

  registerIpcHandler<[AppAdvisorWatcherChatFiringHoldRequest], { ok: true }>(
    IPC_CHANNELS.appAdvisorWatcherHoldFiring,
    async (event, request) => {
      validateHoldRequest(request);
      const canonical = canonicalizeChatFiringHoldRequest({
        scope: request.scope,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      });
      const sender = event?.sender;
      const hasSender = sender !== undefined && typeof sender.id === 'number';
      if (
        hasSender &&
        typeof sender.isDestroyed === 'function' &&
        sender.isDestroyed()
      ) {
        throw new Error('Cannot hold watcher firing for a closed window.');
      }
      const ownerId: HoldOwnerId = hasSender ? sender.id : 'anonymous';
      const key = holdTargetKey(canonical);
      const existingOwnerHolds = holdsByOwner.get(ownerId);
      const hadPrevious = existingOwnerHolds?.has(key) === true;
      const alreadyTrackedGlobally = (ownersByTarget.get(key)?.size ?? 0) > 0;
      if (!hadPrevious) {
        if (
          hasSender &&
          (existingOwnerHolds?.size ?? 0) >= MAX_HOLDS_PER_WINDOW
        ) {
          throw new Error(
            'Too many watcher firing holds are active for this window.',
          );
        }
        if (
          !alreadyTrackedGlobally &&
          ownersByTarget.size >= MAX_TRACKED_HOLD_TARGETS
        ) {
          throw new Error('Too many watcher firing holds are active.');
        }
      }
      if (
        hasSender &&
        typeof sender.once === 'function' &&
        !registeredDestroyedSenders.has(sender.id)
      ) {
        registeredDestroyedSenders.add(sender.id);
        sender.once('destroyed', () => {
          teardownSenderHolds(sender.id);
        });
      }
      clearTeardownTimer(key);
      const entry = addOwnerHold(ownerId, key, canonical);
      try {
        const result = await holdWatcherFiringInDaemon(canonical);
        purgeInactiveOwnersForTarget(key, ownerId);
        if (
          hasSender &&
          typeof sender.isDestroyed === 'function' &&
          sender.isDestroyed() &&
          !liveOtherOwnersExist(key, sender.id)
        ) {
          deadOwners.add(sender.id);
          const teardownEntry =
            holdsByOwner.get(sender.id)?.get(key) ??
            addOwnerHold(sender.id, key, canonical);
          scheduleTeardownRelease(sender.id, key, teardownEntry);
        }
        return result;
      } catch (error) {
        if (!hadPrevious && isDefiniteHoldNotAppliedError(error)) {
          removeOwnerHold(ownerId, key, entry.seq);
        } else if (
          hasSender &&
          typeof sender.isDestroyed === 'function' &&
          sender.isDestroyed() &&
          !liveOtherOwnersExist(key, sender.id)
        ) {
          deadOwners.add(sender.id);
          const teardownEntry =
            holdsByOwner.get(sender.id)?.get(key) ??
            addOwnerHold(sender.id, key, canonical);
          scheduleTeardownRelease(sender.id, key, teardownEntry);
        }
        throw error;
      }
    },
  );

  registerIpcHandler<[AppAdvisorWatcherChatFiringHoldRequest], { ok: true }>(
    IPC_CHANNELS.appAdvisorWatcherReleaseFiring,
    async (event, request) => {
      validateHoldRequest(request);
      const canonical = canonicalizeChatFiringHoldRequest({
        scope: request.scope,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      });
      const sender = event?.sender;
      const ownerId: HoldOwnerId =
        sender !== undefined && typeof sender.id === 'number'
          ? sender.id
          : 'anonymous';
      const key = holdTargetKey(canonical);
      const entry = holdsByOwner.get(ownerId)?.get(key);
      if (!entry) {
        return { ok: true };
      }
      if (liveOtherOwnersExist(key, ownerId)) {
        removeOwnerHold(ownerId, key, entry.seq);
        return { ok: true };
      }
      const onSettled = (): void => {
        removeOwnerHold(ownerId, key, entry.seq);
      };
      try {
        const result = await releaseWatcherFiringInDaemon(
          canonical,
          undefined,
          onSettled,
        );
        removeOwnerHold(ownerId, key, entry.seq);
        return result;
      } catch (error) {
        if (
          !isPermanentNonRetryableReleaseError(error) &&
          !isLocalReleaseQueueFullError(error)
        ) {
          const current = holdsByOwner.get(ownerId)?.get(key);
          if (current && current.seq === entry.seq) {
            current.releasing = true;
          }
        }
        throw error;
      }
    },
  );

  registerIpcHandler<
    [
      {
        watcherId: string;
        deliveryId: string;
        stage?: 'received' | 'completed';
        ok: boolean;
        error?: string;
      },
    ],
    { ok: true }
  >(IPC_CHANNELS.appAdvisorWatcherMessageDelivery, async (_event, request) => {
    if (!isRecord(request)) {
      throw new Error('Watcher message delivery request is required.');
    }
    validateStringId(request.watcherId, 'watcherId');
    validateStringId(request.deliveryId, 'deliveryId');
    if (
      request.stage !== undefined &&
      request.stage !== 'received' &&
      request.stage !== 'completed'
    ) {
      throw new Error('Invalid watcher message delivery stage.');
    }
    if (request.error !== undefined && typeof request.error !== 'string') {
      throw new Error('Invalid watcher message delivery error.');
    }
    await acknowledgeWatcherMessageDeliveryInDaemon({
      watcherId: request.watcherId,
      deliveryId: request.deliveryId,
      ...(request.stage !== undefined ? { stage: request.stage } : {}),
      ok: request.ok === true,
      ...(request.error !== undefined
        ? { error: request.error.slice(0, 4_096) }
        : {}),
    });
    return { ok: true };
  });
}
