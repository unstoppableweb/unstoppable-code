import { randomUUID } from 'node:crypto';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  HookChatClaim,
  HookChatClaimRequest,
  HookQueueAdmission,
  HookQueueEnqueueRequest,
  HookQueueEntryRef,
  HookQueueHost,
  HookQueueKind,
  HookQueueLookup,
  HookQueueSavedEntry,
} from '@canopy/core-runtime/node/initiated-work';
import {
  fromPortableHookQueuePayload,
  toPortableHookQueuePayload,
} from '@canopy/core-runtime/node/initiated-work/hook-queue-portable';
import { OperationCancelRefusedError } from '@canopy/core-runtime/node/operations/service';
import {
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  type CoreHookQueuePayload,
  type InitiatedWorkQueuedHookOutcome,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';

/*
 * The hook queue and hook chat claims on core-daemon (CAN-9909 H2 Part A).
 * Electron main writes no queue file and registers none of the three kinds:
 * every call goes to the daemon over the proven owner session, and the
 * daemon's host steps arrive on one ordered subscription that main answers
 * once per request id. A replayed step joins the answer already under way.
 * Absolute paths stay in main: details are sent relative to the worktree and
 * rebuilt below it. There is no in-process fallback.
 */

/** Every platform: the owner session exists wherever main spawned the daemon. */
export const DAEMON_HOOK_QUEUE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DesktopHookQueue {
  registerHost(kind: HookQueueKind, host: HookQueueHost): void;
  lookup(
    kind: HookQueueKind,
    queueId: string,
    runOperationId: string,
    actionIndex: number,
  ): Promise<HookQueueLookup>;
  enqueue(request: HookQueueEnqueueRequest): Promise<HookQueueAdmission>;
  saveEdit(entry: HookQueueSavedEntry): Promise<void>;
  markStarting(operationId: string): Promise<'started' | 'ended'>;
  finishStarted(
    operationId: string,
    queueId: string,
    outcome: InitiatedWorkQueuedHookOutcome,
  ): Promise<void>;
  finishCancelled(operationId: string, queueId: string): Promise<void>;
  finishFailed(
    operationId: string,
    queueId: string,
    code: 'core.initiatedWork.hookQueue.startFailed',
    message: string,
  ): Promise<void>;
  cancelQueuedPipeline(operationId: string, queueId: string): Promise<boolean>;
  reconcileCancelledPipeline(
    operationId: string,
    queueId: string,
  ): Promise<boolean>;
  removeCancelledPipelinePayload(queueId: string): Promise<void>;
}

type ClaimIds = { chatId: string; userMessageId: string };
export interface DesktopHookChatClaims {
  claim(request: HookChatClaimRequest): Promise<HookChatClaim>;
  lookup(
    request: HookChatClaimRequest,
  ): Promise<Extract<HookChatClaim, { status: 'already_claimed' }> | null>;
  recordAccepted(claimOperationId: string, ids: ClaimIds): Promise<void>;
  recordNotAccepted(
    claimOperationId: string,
    ids: ClaimIds,
    reason: 'returned' | 'removed' | 'cancelled',
  ): Promise<void>;
  recordFailed(claimOperationId: string, message: string): Promise<void>;
}

export interface DaemonHookQueueRouteOptions {
  readonly client: () => Promise<ElectronDaemonOwnerClient>;
  /** The worktree folder queued paths are kept relative to. */
  readonly base: (projectId: string, worktreeId: string) => Promise<string>;
  readonly getOperation: (
    operationId: string,
  ) => Promise<OperationRecord | null>;
  readonly cancelQueuedPipeline: (
    operationId: string,
    queueId: string,
  ) => Promise<boolean>;
  readonly onError: (error: unknown, context: string) => void;
}

type Correlated = Extract<
  CoreHookQueueHostRequest,
  { step: 'resume' | 'reconcile' | 'cancel' }
>;
type Subscription = {
  readonly client: ElectronDaemonOwnerClient;
  handle?: CanopyClientStreamHandle<CoreHookQueueHostRequest, object>;
};

const UNREADABLE =
  "This queued hook work's saved details could not be read, so it was not run.";
const RETRY_MAX_MS = 30_000;
const text = (message: string, fallback: string): string =>
  message.slice(0, 1_024) || fallback;

export function createDaemonHookQueueRoute(
  options: DaemonHookQueueRouteOptions,
): {
  readonly queue: DesktopHookQueue;
  readonly claims: DesktopHookChatClaims;
  close(): void;
} {
  const ownerRun = randomUUID();
  const hosts = new Map<HookQueueKind, HookQueueHost>();
  const early: CoreHookQueueHostRequest[] = [];
  const answers = new Map<string, Promise<CoreHookQueueHostAnswer>>();
  const releases = new Map<string, () => void>();
  const entries = new Map<string, { kind: HookQueueKind; queueId: string }>();
  const claimChats = new Map<string, string>();
  let subscription: Subscription | null = null;
  let opening: Promise<ElectronDaemonOwnerClient> | undefined;
  let retryMs = 1_000;
  let closed = false;

  const remember = (
    operationId: string,
    kind: HookQueueKind,
    queueId: string,
  ): void => {
    entries.set(operationId, { kind, queueId });
  };
  const entryOf = async (
    operationId: string,
  ): Promise<{ kind: HookQueueKind; queueId: string }> => {
    const known = entries.get(operationId);
    if (known) return known;
    const operation = await options.getOperation(operationId);
    if (
      operation?.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND &&
      operation?.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND
    )
      throw new Error('The queued hook work is not recorded.');
    const kind =
      operation.kind === CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND
        ? 'chat'
        : 'pipeline';
    const queueId = operation.receipt.idempotencyKey;
    if (!queueId) throw new Error('The queued hook work has no queue id.');
    remember(operationId, kind, queueId);
    return { kind, queueId };
  };

  const savedOf = async (
    item: Extract<Correlated, { saved: unknown }>,
  ): Promise<HookQueueSavedEntry | null> => {
    const { saved } = item;
    const details =
      saved.payload.kind === 'chat'
        ? saved.payload.chat
        : saved.payload.pipeline;
    const base = await options
      .base(details.projectId, details.worktreeId)
      .catch(() => null);
    const payload = base && fromPortableHookQueuePayload(saved.payload, base);
    return payload
      ? {
          version: 1,
          kind: item.kind,
          queueId: item.queueId,
          runOperationId: saved.runOperationId,
          actionIndex: saved.actionIndex,
          revision: saved.revision,
          savedAt: saved.savedAt,
          payload,
        }
      : null;
  };

  const answer = async (
    host: HookQueueHost,
    ref: HookQueueEntryRef,
    item: Correlated,
  ): Promise<CoreHookQueueHostAnswer> => {
    if (item.step === 'cancel') {
      try {
        await host.cancel(ref);
        return { status: 'cancelled' };
      } catch (error) {
        return {
          status: 'cancel_refused',
          message: text(
            error instanceof OperationCancelRefusedError ? error.message : '',
            'This queued hook work could not be cancelled.',
          ),
        };
      }
    }
    const saved = await savedOf(item);
    if (item.step === 'reconcile')
      return saved ? host.reconcile(ref, saved) : { status: 'lost' };
    if (!saved) return { status: 'invalidated', message: UNREADABLE };
    const released = new Promise<void>((resolve) => {
      releases.set(ref.operationId, resolve);
    });
    const resumed = await host.resume(ref, saved, released);
    return resumed.status === 'invalidated'
      ? { status: 'invalidated', message: text(resumed.message, UNREADABLE) }
      : resumed;
  };

  const reply = (item: Correlated, result: CoreHookQueueHostAnswer): void => {
    const client = subscription?.client;
    // Unsent answers are asked again on the next subscription.
    if (!client) return;
    client
      .instruction('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: result,
      })
      .then(
        (acked) => {
          if (acked.status === 'ack') answers.delete(item.requestId);
        },
        (error: unknown) => options.onError(error, 'hook-queue-answer'),
      );
  };

  const dispatch = (
    host: HookQueueHost,
    item: CoreHookQueueHostRequest,
  ): void => {
    const ref: HookQueueEntryRef = {
      kind: item.kind,
      operationId: item.operationId,
      queueId: item.queueId,
      operation: item.operation,
    };
    remember(item.operationId, item.kind, item.queueId);
    if (item.step === 'reserve') host.reserve(ref);
    else if (item.step === 'release') host.release(ref);
    else if (item.step === 'cancelled') host.cancelled?.(ref);
    else if (item.step === 'released') {
      releases.get(item.operationId)?.();
      releases.delete(item.operationId);
    } else {
      let work = answers.get(item.requestId);
      if (!work) {
        work = answer(host, ref, item).catch((error: unknown) => {
          options.onError(error, `hook-queue-${item.step}`);
          return item.step === 'reconcile'
            ? { status: 'lost' as const }
            : item.step === 'resume'
              ? { status: 'invalidated' as const, message: UNREADABLE }
              : {
                  status: 'cancel_refused' as const,
                  message: 'This queued hook work could not be cancelled.',
                };
        });
        answers.set(item.requestId, work);
      }
      void work.then((result) => reply(item, result));
    }
  };

  const receive = (item: CoreHookQueueHostRequest): void => {
    const host = hosts.get(item.kind);
    if (host) dispatch(host, item);
    else early.push(item);
  };

  const ended = (ended: Subscription): void => {
    if (subscription !== ended) return;
    subscription = null;
    ended.handle?.close();
    retryLater();
  };
  const retryLater = (): void => {
    if (closed || hosts.size === 0) return;
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    setTimeout(() => {
      if (closed || subscription) return;
      attached().catch(() => retryLater());
    }, delay).unref?.();
  };
  const open = async (): Promise<ElectronDaemonOwnerClient> => {
    const client = await options.client();
    if (closed) throw new Error('The hook queue is closed.');
    const opened: Subscription = { client };
    // Set first: frames can precede the open result.
    subscription = opened;
    try {
      opened.handle = await client.openStream(
        'core.initiatedWork.queue.hostRequests',
        { ownerRun },
        {
          onFrame: (frame) => {
            if (subscription !== opened) return;
            if (frame.kind === 'end') ended(opened);
            else receive(frame.item);
          },
        },
      );
    } catch (error) {
      if (subscription === opened) subscription = null;
      throw error;
    }
    retryMs = 1_000;
    client.signal.addEventListener('abort', () => ended(opened), {
      once: true,
    });
    if (client.signal.aborted) ended(opened);
    return client;
  };
  /** The owner client once its host subscription is open; the daemon refuses calls before. */
  const attached = (): Promise<ElectronDaemonOwnerClient> => {
    if (subscription?.handle) return Promise.resolve(subscription.client);
    opening ??= open().finally(() => {
      opening = undefined;
    });
    return opening;
  };

  const finish = async (
    kind: HookQueueKind,
    operationId: string,
    queueId: string,
    result:
      | { kind: 'started'; outcome: InitiatedWorkQueuedHookOutcome }
      | { kind: 'cancelled' }
      | { kind: 'failed'; message: string },
  ): Promise<void> => {
    await (
      await attached()
    ).instruction('core.initiatedWork.queue.finish', {
      kind,
      operationId,
      queueId,
      result,
    });
  };
  const portable = async (
    kind: HookQueueKind,
    payload: unknown,
    projectId: unknown,
    worktreeId: unknown,
  ): Promise<CoreHookQueuePayload> => {
    if (typeof projectId !== 'string' || typeof worktreeId !== 'string')
      throw new Error('The queued hook work names no worktree.');
    const wire = toPortableHookQueuePayload(
      kind,
      payload,
      await options.base(projectId, worktreeId),
    );
    if (!wire)
      throw new Error(
        'The queued hook work names a location outside its worktree.',
      );
    return wire;
  };
  const reconcileCancelledPipeline = async (
    operationId: string,
    queueId: string,
  ): Promise<boolean> => {
    const operation = await options.getOperation(operationId);
    return (
      operation?.kind === CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND &&
      operation.receipt.idempotencyKey === queueId &&
      operation.status === 'cancelled'
    );
  };

  const queue: DesktopHookQueue = {
    registerHost(kind, host): void {
      hosts.set(kind, host);
      const waiting = early.splice(0);
      for (const item of waiting)
        if (item.kind === kind) dispatch(host, item);
        else early.push(item);
      attached().catch((error: unknown) => {
        options.onError(error, 'hook-queue-attach');
        retryLater();
      });
    },
    async lookup(kind, queueId, runOperationId, actionIndex) {
      const { lookup } = await (
        await attached()
      ).query('core.initiatedWork.queue.lookup', {
        kind,
        queueId,
        runOperationId,
        actionIndex,
      });
      if (lookup.status === 'waiting')
        remember(lookup.operationId, kind, queueId);
      return lookup;
    },
    async enqueue(request) {
      const { workspaceId, worktreeId, executionId } = request.scope;
      const payload = await portable(
        request.kind,
        request.payload,
        workspaceId,
        worktreeId,
      );
      const { admission } = await (
        await attached()
      ).instruction('core.initiatedWork.queue.enqueue', {
        kind: request.kind,
        queueId: request.queueId,
        runOperationId: request.runOperationId,
        actionIndex: request.actionIndex,
        scope: {
          workspaceId: workspaceId as string,
          worktreeId: worktreeId as string,
          ...(executionId !== undefined ? { executionId } : {}),
        },
        payload,
      });
      remember(
        admission.status === 'queued'
          ? admission.operationId
          : admission.operation.operationId,
        request.kind,
        request.queueId,
      );
      return admission;
    },
    async saveEdit(entry) {
      const saved = entry.payload as Record<string, unknown>;
      const payload = await portable(
        'chat',
        saved,
        saved.projectId,
        saved.worktreeId,
      );
      if (payload.kind !== 'chat')
        throw new Error('Only a queued hook chat can be edited.');
      await (
        await attached()
      ).instruction('core.initiatedWork.queue.edit', {
        queueId: entry.queueId,
        runOperationId: entry.runOperationId,
        actionIndex: entry.actionIndex,
        revision: entry.revision,
        payload: payload.chat,
      });
    },
    async markStarting(operationId) {
      const { kind, queueId } = await entryOf(operationId);
      const { status } = await (
        await attached()
      ).instruction('core.initiatedWork.queue.markStarting', {
        kind,
        operationId,
        queueId,
      });
      return status;
    },
    finishStarted: (operationId, queueId, outcome) =>
      finish(outcome.kind, operationId, queueId, { kind: 'started', outcome }),
    async finishCancelled(operationId, queueId) {
      const { kind } = await entryOf(operationId);
      await finish(kind, operationId, queueId, { kind: 'cancelled' });
    },
    async finishFailed(operationId, queueId, _code, message) {
      const { kind } = await entryOf(operationId);
      await finish(kind, operationId, queueId, {
        kind: 'failed',
        message: text(message, 'The queued hook work could not start.'),
      });
    },
    async cancelQueuedPipeline(operationId, queueId) {
      try {
        return await options.cancelQueuedPipeline(operationId, queueId);
      } catch (error) {
        // The daemon may have committed before its reply was lost.
        if (await reconcileCancelledPipeline(operationId, queueId)) return true;
        throw error;
      }
    },
    reconcileCancelledPipeline,
    async removeCancelledPipelinePayload(queueId) {
      const found = [...entries].find(
        ([, entry]) => entry.kind === 'pipeline' && entry.queueId === queueId,
      );
      if (!found) throw new Error('The queued workflow is not recorded.');
      await finish('pipeline', found[0], queueId, { kind: 'cancelled' });
    },
  };

  const finishClaim = async (
    claimOperationId: string,
    chatId: string,
    result:
      | { kind: 'accepted'; userMessageId: string }
      | {
          kind: 'not_accepted';
          userMessageId: string;
          reason: 'returned' | 'removed' | 'cancelled';
        }
      | { kind: 'failed'; message: string },
  ): Promise<void> => {
    await (
      await attached()
    ).instruction('core.initiatedWork.chatClaim.finish', {
      claimOperationId,
      chatId,
      result,
    });
    claimChats.delete(claimOperationId);
  };
  const claims: DesktopHookChatClaims = {
    async claim(request) {
      const { claim } = await (
        await attached()
      ).instruction('core.initiatedWork.chatClaim.claim', request);
      claimChats.set(claim.claimOperationId, request.chatId);
      return claim;
    },
    async lookup(request) {
      const { claim } = await (
        await attached()
      ).query('core.initiatedWork.chatClaim.lookup', request);
      if (claim) claimChats.set(claim.claimOperationId, request.chatId);
      return claim;
    },
    recordAccepted: (claimOperationId, ids) =>
      finishClaim(claimOperationId, ids.chatId, {
        kind: 'accepted',
        userMessageId: ids.userMessageId,
      }),
    recordNotAccepted: (claimOperationId, ids, reason) =>
      finishClaim(claimOperationId, ids.chatId, {
        kind: 'not_accepted',
        userMessageId: ids.userMessageId,
        reason,
      }),
    async recordFailed(claimOperationId, message) {
      const chatId =
        claimChats.get(claimOperationId) ??
        (await options.getOperation(claimOperationId))?.scope.chatId;
      if (!chatId) throw new Error('The hook chat claim is not recorded.');
      await finishClaim(claimOperationId, chatId, {
        kind: 'failed',
        message: text(message, 'The hook chat could not start.'),
      });
    },
  };

  return {
    queue,
    claims,
    close(): void {
      closed = true;
      const current = subscription;
      subscription = null;
      current?.handle?.close();
    },
  };
}
