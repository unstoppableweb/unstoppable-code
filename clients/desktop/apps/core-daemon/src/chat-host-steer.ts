import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns';
import { assertChatPairingAuthorized } from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import type { ChatQueueServiceDependencies } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  isInputLedger,
  observeInputDelivery,
  type InputLedger,
  type InputRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  WorkerAgentTurnSteerParamsSchema,
  WorkerAgentTurnSteerResultSchema,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell/input-delivery';
import { parseLiveShareQuoteMarker } from '@canopy/protocol/untrusted-quote';
import {
  resolveLaunchPolicyOwners,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';

type SteerQueued = NonNullable<ChatQueueServiceDependencies['steerQueued']>;
type SteerTurns = Pick<CoreChatTurnRuns, 'steer' | 'steeringOf'>;
type SteerAnswer =
  | WorkerAgentTurnSteerResult
  | 'gone'
  | { readonly kind: 'unknown'; readonly failure?: undefined };

export interface DaemonChatSteerOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getTurns: () => SteerTurns | undefined;
  readonly attempts: Pick<
    DaemonChatTurnAttempts,
    'running' | 'ownerAtSend' | 'steerOwnerRevision'
  >;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

const EMPTY_LEDGER: InputLedger = { version: 1, epoch: 0, rows: [] };
/** What main's steer adds to the prompt (files, plan, context, sender). */
const PROMPT_FIELDS = (
  'fileReferences attachmentPaths attachmentPromptContexts activePlan ' +
  'pendingSystemInstructions hiddenContext agentSent agentSendSetup ' +
  'queuedPlanImplementation'
).split(' ');
/**
 * CAN-9908 L2-B3a: a delegate's upward row names its sender for display
 * only; the broker already wrapped the text it steers.
 */
const delegateSender = (request: Record<string, unknown>): boolean =>
  request.managedDelegationDeliveryId !== undefined &&
  request.managedDelegationDeliveryId === request.userMessageId &&
  Reflect.get(Object(request.agentSent), 'kind') === 'managed_delegate';
/** A row whose steer prompt only main builds yet (A2c): it stays queued. */
export const needsPreparedPrompt = (
  request: Record<string, unknown>,
): boolean =>
  PROMPT_FIELDS.some(
    (field) =>
      !(field === 'agentSent' && delegateSender(request)) &&
      [request[field]].flat().some((v) => v != null),
  ) ||
  request.inputMode === 'voice' ||
  parseLiveShareQuoteMarker(String(request.text)) !== null;
const UNAVAILABLE = 'Steering is unavailable for the current session';
const NO_LONGER_AVAILABLE =
  'The queued input was no longer available to steer.';

function steeringUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: UNAVAILABLE,
    retry: { kind: 'never' },
  });
}

/** The ledger after a submit's answer; the same ledger when nothing changes. */
function settled(
  ledger: InputLedger,
  rowId: string,
  attemptId: string,
  answer: SteerAnswer,
  caps: ChatSteeringCapabilities,
  now: number,
): InputLedger {
  // The daemon worker never answers `pending`; it reads as unknown.
  if (answer !== 'gone' && answer.kind !== 'rejected')
    return observeInputDelivery(
      ledger,
      {
        type: 'canopy_input_delivery',
        provider: caps.provider,
        generation: caps.generation,
        attemptId,
        phase: answer.kind === 'accepted' ? 'accepted' : 'unknown',
        ...(answer.kind === 'accepted' &&
          answer.providerTurnId && { providerTurnId: answer.providerTurnId }),
        ...(answer.kind === 'unknown' &&
          answer.failure && { failure: answer.failure }),
      },
      now,
      caps.generation,
    );
  // Main's markNeverSent: a refusal, or a run that ended before the steer.
  return {
    ...ledger,
    rows: ledger.rows.map((row) =>
      row.id === rowId &&
      row.currentAttemptId === attemptId &&
      (row.state === 'sending' || row.state === 'pending')
        ? {
            ...row,
            revision: row.revision + 1,
            state: 'cancelled',
            reason: answer === 'gone' ? NO_LONGER_AVAILABLE : answer.reason,
          }
        : row,
    ),
  };
}

/** CAN-9908: a message's input row a steer claim wrote (it took a queue copy). */
export function steerRow(ledger: unknown, id: string): InputRow | undefined {
  return isInputLedger(ledger)
    ? ledger.rows.find(
        (row) =>
          row.id === id &&
          row.attempts.some(({ queueId }) => queueId !== undefined),
      )
    : undefined;
}

/**
 * CAN-9908 L2-A2a: the daemon port of main's `steerQueuedInternal`. One claim
 * writes the `sending` row, takes the queue copy and stops the send's AQ-6
 * attempt; it settles as main does (A2b restores an ordinary fallback).
 */
export function createDaemonChatSteer(
  options: DaemonChatSteerOptions,
): SteerQueued {
  const now = options.now ?? Date.now;
  return async (
    request,
    _queuedIds,
    receipt,
    claimed,
    origin,
    _fallback,
    pairing,
    takenQueueId,
    typed,
  ) => {
    // Typed steer (CAN-10286) needs settings the steering event lacks.
    if (typed) throw steeringUnavailable();
    const { actor, row: sender } = pairing;
    const canCommit =
      actor && sender ? (): boolean => actor() && sender() : (actor ?? sender);
    assertChatPairingAuthorized(canCommit);
    const repository = options.getRepository();
    const turns = options.getTurns();
    const chatId = request.chatId;
    const scope = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const run =
      repository && turns
        ? (await options.attempts.running(scope))
            .filter((candidate) => candidate.chatId === chatId)
            .pop()
        : undefined;
    const caps = run && turns?.steeringOf(run.turnRunId);
    if (!repository || !turns || !run || !caps) throw steeringUnavailable();
    // Main's OrdinarySteerFallbackError: the queue keeps the row as ordinary,
    // also when steering only request.text would drop part of its prompt.
    if (
      !caps.steer ||
      caps.steerBlockedReason !== undefined ||
      needsPreparedPrompt({ ...request })
    )
      throw Object.assign(new Error(UNAVAILABLE), { fallback: 'ordinary' });
    const attemptId = randomUUID();
    const steer = {
      attemptId,
      userMessageId: request.userMessageId,
      text: request.text,
      expected: { generation: caps.generation },
    };
    // What the worker would refuse (an empty text) never claims the row.
    const checked = WorkerAgentTurnSteerParamsSchema.safeParse({
      ...steer,
      turnRunId: run.turnRunId,
    });
    if (!checked.success) throw steeringUnavailable();
    const createdAt = now();
    const rowId = request.userMessageId;
    let epoch = 0;
    const { ownerAtSend, steerOwnerRevision } = options.attempts;
    // The full check can wait on Cloud and Git. Only local facts may be
    // compared under the scope lease, which output and Stop also need.
    const revision = async (): Promise<string | undefined> =>
      steerOwnerRevision?.(scope.projectId);
    const before = ownerAtSend && (await revision().catch(() => undefined));
    if (
      ownerAtSend &&
      (await ownerAtSend(scope.projectId).catch(() => undefined))?.kind !==
        'personal'
    )
      throw Object.assign(new Error(UNAVAILABLE), { fallback: 'ordinary' });
    const requirePersonalWorkspace = async (): Promise<void> => {
      if (
        before === undefined ||
        before !== (await revision().catch(() => undefined))
      )
        throw Object.assign(new Error(UNAVAILABLE), { fallback: 'ordinary' });
    };
    const commit = await repository.transactWith(
      scope,
      async (current, _revision, transaction) => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === chatId && candidate.kind !== 'file',
        );
        if (!tab) throw steeringUnavailable();
        const stored = tab.inputDelivery;
        if (stored !== undefined && !isInputLedger(stored))
          throw new Error('Unsupported message history version');
        const ledger = stored ?? EMPTY_LEDGER;
        const previous = ledger.rows.find(({ id }) => id === rowId);
        if (previous && previous.state !== 'queued')
          throw new Error('This message already has a delivery attempt');
        epoch = ledger.epoch;
        const record = transaction.turnLaunchAttempts?.forMessage(
          chatId,
          rowId,
        );
        const bound =
          record?.queueEntryId === takenQueueId ? record : undefined;
        if (ownerAtSend) {
          if (
            bound?.sentOwner?.kind !== 'personal' ||
            resolveLaunchPolicyOwners(
              scope.projectId,
              tab,
              true,
              true,
              bound.sentOwner,
            ).some((owner) => owner === null || owner?.kind === 'organization')
          )
            throw Object.assign(new Error(UNAVAILABLE), {
              fallback: 'ordinary',
            });
          await requirePersonalWorkspace();
        }
        // Admitted or parked (never sent): stopped here, AQ-6 option (i).
        if (bound && bound.state !== 'admitted' && bound.state !== 'parked')
          throw new Error('This message already has a delivery attempt');
        if (bound) {
          // A parked claim never launched: dropped (intent kept), so a stale
          // receipt's changed-intent replay reads stopped_before_handoff.
          const { claim: _unlaunched, ...unclaimed } = bound;
          void _unlaunched;
          transaction.turnLaunchAttempts?.put({
            ...unclaimed,
            state: 'stopped',
            reason: 'stopped_before_handoff',
            stopRequestId: `steer-claim:${attemptId}`,
          });
        }
        const runtime = current.runtimeByChatId[chatId];
        // CAN-9908 L2-B3a: a host delivery never overtakes a saved row (one
        // parked since the queue hydrated included) nor revives a withdrawn one.
        if (
          request.managedDelegationDeliveryId === rowId &&
          ((runtime?.queuedMessageIds ?? []).some(
            (id) => id !== takenQueueId,
          ) ||
            tab.unacceptedTurnEnds?.[rowId] !== undefined)
        )
          throw steeringUnavailable();
        const row: InputRow = {
          id: rowId,
          revision: (previous?.revision ?? 0) + 1,
          createdAt: previous?.createdAt ?? createdAt,
          state: 'sending',
          text: request.text,
          payload: request,
          settingsKey: '', // Until A2c ports `inputSettingsKey`: no tab's.
          origin,
          currentAttemptId: attemptId,
          attempts: [
            ...(previous?.attempts ?? []),
            {
              id: attemptId,
              generation: caps.generation,
              provider: caps.provider,
              createdAt,
              submittedText: request.text,
              displayText: request.text,
              payloadSnapshot: structuredClone(request),
              rootUserMessageId: runtime?.activeTurn?.userMessageId,
              queueId: takenQueueId,
            },
          ],
        };
        return [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: {
              inputDelivery: {
                ...ledger,
                rows: [
                  ...ledger.rows.filter((candidate) => candidate.id !== rowId),
                  row,
                ],
              },
            },
          },
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              ...(runtime ?? { status: 'streaming' as const }),
              // The durable list: a row parked since the queue hydrated stays.
              queuedMessageIds: (runtime?.queuedMessageIds ?? []).filter(
                (id) => id !== takenQueueId,
              ),
              ...(runtime?.queuedMessages && {
                queuedMessages: runtime.queuedMessages.filter(
                  (message) => message.id !== takenQueueId,
                ),
              }),
            },
          },
        ];
      },
      {
        source: 'renderer-command',
        mutationId: receipt.commandId,
        commandResult: receipt,
        chatIds: [chatId],
        // The transaction holds the tab and attempt. Recheck the independent
        // workspace selection after staging, immediately before publication.
        ...(ownerAtSend && { preparePublish: requirePersonalWorkspace }),
        beforePublish: () => {
          // Unpaired, or the run moved on, before the claim: the row stays queued.
          assertChatPairingAuthorized(canCommit);
          const live = turns.steeringOf(run.turnRunId);
          if (
            !live?.steer ||
            live.generation !== caps.generation ||
            live.provider !== caps.provider
          )
            throw steeringUnavailable();
        },
      },
    );
    // A replayed mutation id wrote nothing: there is no claim to own.
    if (!commit.applied) throw steeringUnavailable();
    claimed(); // The queue may restore the row only before this durable boundary.
    let answer: SteerAnswer = 'gone';
    // A project link has no local revision to compare under the lease, so the
    // owner is read in full once more, after the lease and before the handoff.
    const personal =
      !ownerAtSend ||
      (await ownerAtSend(scope.projectId).catch(() => undefined))?.kind ===
        'personal';
    try {
      // Never a handoff: the daemon worker refuses one.
      // CAN-9908 L2-B3a: authority lost since the claim: never handed off.
      const dispatched =
        !personal || canCommit?.() === false
          ? null
          : await turns.steer(run.turnRunId, steer, attemptId);
      const parsed =
        dispatched &&
        WorkerAgentTurnSteerResultSchema.safeParse(dispatched.result);
      // An answer for another attempt says nothing about this one.
      if (parsed)
        answer =
          parsed.success && parsed.data.attemptId === attemptId
            ? parsed.data
            : { kind: 'unknown' };
    } catch (error) {
      // An ended run (or null: detached) never took it; else: uncertain.
      answer =
        error instanceof CanopyOperationError &&
        error.payload.code === 'worker.agent.runNotFound'
          ? 'gone'
          : { kind: 'unknown' };
    }
    try {
      await repository.transactWith(
        scope,
        (current) => {
          const ledger = current.tabsFile.tabs.find(
            ({ id }) => id === chatId,
          )?.inputDelivery;
          if (!isInputLedger(ledger) || ledger.epoch !== epoch) return [];
          const next = settled(ledger, rowId, attemptId, answer, caps, now());
          return next === ledger
            ? []
            : [
                {
                  type: 'tab.metadata_patched',
                  tabId: chatId,
                  patch: { inputDelivery: next },
                },
              ];
        },
        { source: 'automation', chatIds: [chatId] },
      );
    } catch (error) {
      // KNOWN GAP: the row stays sending; no daemon recovery settles it yet.
      options.onError?.(error, 'chat-host-steer:settle');
    }
    return true;
  };
}
