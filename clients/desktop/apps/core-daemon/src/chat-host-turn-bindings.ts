import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { StoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import {
  CORE_CHAT_TURN_LAUNCH_REVISION,
  CoreChatTurnLaunchIntentSchema,
  type CoreChatTurnLaunchResult,
} from '@canopy/protocol/canopy-core';
import type { DaemonChatTurnResumeLauncher } from './chat-host-live-turns';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import type { DaemonChatQueueExecutionSeam } from './chat-host-queue';
import {
  chatTurnLaunchRefused,
  type DaemonChatTurnAttemptKey,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';

/**
 * CAN-9199 L2-1': the chat host's live-turn bindings over its own turn
 * attempts (CAN-9909 8-C D2/D3/D5a). Composed only where turn attempts
 * compose (behind every agent namespace row), so they stay inert until S4.
 *
 * - Queue execution: a drain launches the row's minted attempt
 *   (`launchQueued`, with the intent its send stored); a queue cancel stops
 *   the chat's live attempt (`stopQueued`, which reaches the provider for an
 *   accepted run). Provider turn activity comes from the host's canonical
 *   turn ownership, never from this seam.
 * - Stop offers resume: an attempt Stop that ended an accepted run records
 *   this process's resume offer, once per stopRequestId.
 * - Resume: a fresh generation for the stopped message, minted in its own
 *   transaction with the stopped attempt's intent, launched under the resume
 *   caller's own context (the proven desktop peer gate applies unchanged).
 */

type Scope = DaemonChatTurnAttemptKey['scope'];

async function readView(
  getRepository: () => ChatStateV2Repository | undefined,
  scope: Scope,
): Promise<{
  readonly repository: ChatStateV2Repository;
  readonly view: ChatTurnLaunchAttemptsView;
}> {
  const repository = getRepository();
  if (!repository)
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'The chat host has not started.',
      retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
    });
  return {
    repository,
    view: new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    ),
  };
}

function keyOf(
  scope: Scope,
  record: ChatTurnLaunchAttemptRecord,
): DaemonChatTurnAttemptKey {
  return {
    scope,
    chatId: record.chatId,
    messageId: record.messageId,
    eventNamespace: record.eventNamespace,
    admissionGeneration: record.admissionGeneration,
  };
}

type Dispatch = DaemonChatQueueExecutionSeam['dispatch'];
type DispatchOutcome = Exclude<Awaited<ReturnType<Dispatch>>, void>;

/** A launch's disposition as the queue settles a dispatch. */
function dispatchOutcome(
  result: CoreChatTurnLaunchResult,
  owner: { readonly dispatchOwner: symbol; readonly operationEpoch: number },
): DispatchOutcome {
  switch (result.disposition) {
    case 'accepted':
      return { kind: 'accepted', ...owner };
    case 'pending':
    case 'outcome_unknown':
      return { kind: 'held', ...owner };
    case 'parked':
      return {
        kind: 'parked',
        blockedByTurnId: result.blockingTurnId,
        receiptGeneration: result.admissionGeneration,
        promptCommitted: true,
        queueEntryId: result.queueEntryId,
        ...owner,
      };
    case 'stopped':
      return { kind: 'refused', reason: 'cancelled', ...owner };
    case 'rejected':
      return {
        kind: 'failed',
        error: chatTurnLaunchRefused(result.reason),
        providerStart: 'not-started',
        ...owner,
      };
    case 'accept_failed':
      return {
        kind: 'failed',
        error: chatTurnLaunchRefused('harness_unavailable'),
        providerStart: 'not-started',
        ...owner,
      };
  }
}

/** The queue's live execution over the host's turn attempts. */
export function createDaemonChatQueueExecution(options: {
  readonly attempts: DaemonChatTurnAttempts;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}): DaemonChatQueueExecutionSeam {
  const { ownerAtSend } = options.attempts;
  return {
    ...(ownerAtSend && { ownerAtEdit: ownerAtSend }),
    dispatch: async (request, _origin, _fromQueue, authorization) => {
      const scope = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      };
      const { view } = await readView(options.getRepository, scope);
      const record = view.forMessage(request.chatId, request.userMessageId);
      // Only a send minted with its queue row drains; nothing else launches.
      if (!record?.queueEntryId) throw chatTurnLaunchRefused('not_admitted');
      const result = await options.attempts.launchQueued(
        keyOf(scope, record),
        record.queueEntryId,
      );
      if (authorization)
        return dispatchOutcome(result, {
          dispatchOwner: authorization.dispatchOwner,
          operationEpoch: authorization.operationEpoch,
        });
      if (result.disposition === 'accepted') return undefined;
      const outcome = dispatchOutcome(result, {
        dispatchOwner: Symbol('unowned'),
        operationEpoch: 0,
      });
      if (outcome.kind === 'failed') throw outcome.error;
      return outcome;
    },
    cancel: async (target, cancelOptions) => {
      const scope = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      };
      const { view } = await readView(options.getRepository, scope);
      const live = view
        .toLedger()
        .records.filter(
          ({ chatId, state }) =>
            chatId === target.chatId &&
            (state === 'admitted' ||
              state === 'claimed' ||
              state === 'accepted'),
        )
        .sort((a, b) => b.admissionGeneration - a.admissionGeneration)[0];
      cancelOptions?.beforeInterrupt?.();
      if (!live) return;
      await options.attempts.stopQueued(
        keyOf(scope, live),
        `queue-stop:${randomUUID()}`,
      );
    },
    hasActiveProviderTurn: () => false,
  };
}

/** How many Stop request ids the resume-offer replay guard keeps. */
const OFFERED_STOPS_KEPT = 4_096;

/**
 * Turn attempts whose attempt Stop of an accepted run, or the user's turn
 * Stop (`stopQueued` with `offerResume`), records the resume offer (main's
 * Stop offers it too). A replayed Stop never offers again, so
 * a resume already dispatched is never offered twice.
 */
export function withDaemonChatResumeOffers(
  attempts: DaemonChatTurnAttempts,
  options: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly resumes: StoppedTurnResumeService;
    /** Logs an offer that could not be recorded; never throws. */
    readonly onError?: (error: unknown, context: string) => void;
  },
): DaemonChatTurnAttempts {
  // Replay guard only: bounded, oldest first out. A record a resume already
  // superseded is never offered again whatever the set still holds.
  const offered = new Set<string>();
  const remember = (stopRequestId: string): void => {
    offered.add(stopRequestId);
    for (const oldest of offered) {
      if (offered.size <= OFFERED_STOPS_KEPT) break;
      offered.delete(oldest);
    }
  };
  const readOffer = async (
    scope: Scope,
    stopRequestId: string,
    locate: (
      view: ChatTurnLaunchAttemptsView,
    ) => ChatTurnLaunchAttemptRecord | undefined,
  ): Promise<void> => {
    if (offered.has(stopRequestId)) return;
    const { view } = await readView(options.getRepository, scope);
    const record = locate(view);
    if (
      record?.state === 'ended' &&
      record.stopRequestId === stopRequestId &&
      record.intent &&
      view.forMessage(record.chatId, record.messageId)?.attemptRef ===
        record.attemptRef
    ) {
      remember(stopRequestId);
      options.resumes.offer(
        { ...scope, chatId: record.chatId },
        record.messageId,
      );
    }
  };
  /**
   * The Stop is already durable here, so a failed offer never fails it
   * (CAN-10760 R8): the read is tried once more, then only the offer is lost.
   */
  const offer = async (
    ...args: Parameters<typeof readOffer>
  ): Promise<void> => {
    try {
      await readOffer(...args).catch(() => readOffer(...args));
    } catch (error) {
      options.onError?.(error, 'chat-turn-stop:resume-offer');
    }
  };
  return {
    ...attempts,
    stop: async (exact, context) => {
      const outcome = await attempts.stop(exact, context);
      if (outcome === 'stopped')
        await offer(
          {
            projectId: exact.scope.workspaceId,
            worktreeId: exact.scope.worktreeId,
          },
          exact.stopRequestId,
          (view) => view.find(exact.attemptRef),
        );
      return outcome;
    },
    stopQueued: async (key, stopRequestId, stopOptions) => {
      const outcome = await attempts.stopQueued(
        key,
        stopRequestId,
        stopOptions,
      );
      if (outcome === 'stopped' && stopOptions?.offerResume)
        await offer(key.scope, stopRequestId, (view) =>
          view.forMessage(key.chatId, key.messageId),
        );
      return outcome;
    },
  };
}

/** What a resume may (re)launch from: its message's newest attempt. */
const RESUMABLE = new Set(['ended', 'admitted', 'rejected', 'accept_failed']);

/**
 * Starts a resumed turn on the stopped attempt's own launch intent. The offer
 * is checked without being taken (`isOffered`) and marked dispatched
 * (`isCurrent`) only once a launch is accepted, so a refused launch leaves it
 * available and a retry really retries: it reuses a minted, unclaimed
 * generation, or mints the next one after a refused one.
 */
export function createDaemonChatTurnResumeLauncher(options: {
  readonly attempts: DaemonChatTurnAttempts;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}): DaemonChatTurnResumeLauncher {
  return async ({
    scope,
    chatId,
    userMessageId,
    attemptId,
    isCurrent,
    isOffered = isCurrent,
    context,
  }) => {
    const { repository, view } = await readView(options.getRepository, scope);
    const newest = view.forMessage(chatId, userMessageId);
    const intent = CoreChatTurnLaunchIntentSchema.safeParse(newest?.intent);
    if (
      !newest ||
      !intent.success ||
      !RESUMABLE.has(newest.state) ||
      (newest.state === 'ended' && newest.outcome !== 'cancelled')
    )
      throw chatTurnLaunchRefused('not_admitted');
    if (!isOffered()) return false;
    let receipt:
      | { attemptRef: string; admissionGeneration: number }
      | undefined =
      // An earlier resume minted this generation and its launch refused
      // before the claim. It is reused without the transaction's attemptRef
      // recheck on purpose: attempts.launch itself refuses a superseded
      // generation (generation_superseded) and a claimed one (receipt_spent).
      newest.state === 'admitted'
        ? {
            attemptRef: newest.attemptRef,
            admissionGeneration: newest.admissionGeneration,
          }
        : undefined;
    if (!receipt)
      await repository.transactWith(
        scope,
        (_current, _revision, transaction) => {
          // A newer send or resume superseded it: mint nothing.
          if (
            transaction.turnLaunchAttempts?.forMessage(chatId, userMessageId)
              ?.attemptRef !== newest.attemptRef
          )
            return [];
          receipt = options.attempts.mint(transaction, {
            manualResume: true,
            key: {
              scope,
              chatId,
              messageId: userMessageId,
              eventNamespace: newest.eventNamespace,
              admissionGeneration: newest.admissionGeneration + 1,
            },
            intent: intent.data,
            // Whose work the message was, not whose the workspace is now.
            ...(newest.sentOwner && { sentOwner: newest.sentOwner }),
          });
          return [];
        },
        {
          source: 'renderer-command',
          mutationId: `turn-resume:${attemptId}:${randomUUID()}`,
          chatIds: [chatId],
        },
      );
    if (!receipt) throw chatTurnLaunchRefused('generation_superseded');
    const launchRequestId = `resume-${attemptId}-${receipt.admissionGeneration}`;
    const result = await options.attempts.launch(
      {
        scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
        chatId,
        messageId: userMessageId,
        receipt,
        launchRequestId,
        intent: intent.data,
        revision: CORE_CHAT_TURN_LAUNCH_REVISION,
        _meta: { idempotencyKey: launchRequestId },
      },
      context,
    );
    // A refusal leaves the offer available: the next resume retries.
    if (result.disposition === 'rejected' || result.disposition === 'stopped')
      throw chatTurnLaunchRefused(result.reason);
    if (result.disposition === 'accept_failed')
      throw chatTurnLaunchRefused('harness_unavailable');
    // Best-effort dispatched-marking: the turn is already running, so this
    // answers true whatever isCurrent() returns (an offer a newer send hid
    // meanwhile simply stays hidden).
    isCurrent();
    return true;
  };
}
