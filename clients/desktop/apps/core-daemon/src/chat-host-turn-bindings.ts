import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { turnPreparationRefusal } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { StoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import {
  chatTurnLaunchRevisionOf,
  CoreChatTurnLaunchIntentSchema,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DaemonChatTurnResumeLauncher } from './chat-host-live-turns';
import type { DaemonChatTurnOwnership } from './chat-turn-ownership';
import { isProviderStopRefusal } from './chat-host-running-turn';
import {
  daemonClaudeAccountNow,
  daemonClaudeKeptSessions,
  type DaemonClaudeKeptSessions,
} from './agent-claude-kept-sessions';
import {
  DaemonTurnHeldForBackgroundWorkError,
  daemonSessionReuseFor,
  type DaemonSessionReuseSource,
} from './chat-turn-session-reuse';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import {
  chatTurnNotEndedError,
  isBillingExpectationRefusal,
  isHiddenQueueRow,
  underOwnWorktreeId,
  type DaemonChatQueueExecutionSeam,
} from './chat-host-queue';
import {
  hasPersonsCodexWork,
  queuedRowEndsPersonsCodexWork,
} from './chat-codex-left-work';
import {
  oldWakeUpDenyRules,
  type QueuedRequest,
} from './chat-queued-row-intent';
import { queuedRowFromAgent } from './chat-queued-row-files';
import {
  claimedRowIsAgents,
  offerChatFacts,
  offerFilesTooLarge,
  offerSenderFacts,
  mainClaimRefused,
  mainHostedRunOf,
  type OfferFacts,
} from './chat-turn-main-claims';
import { isVoiceHandoff } from './chat-turn-attempt-fields';
import {
  pinnedConnectionOf,
  runsOnlyHere,
} from './chat-turn-pinned-connection';
import {
  keepQueuedCoworkPlan,
  queuedMainReason,
  type ChatTab,
} from './chat-turn-dispatch-match';
import { attestedRoutingRoute } from './chat-turn-credentials';
import { startsOver } from './chat-turn-launch-builder';
import { noteSendingNow } from './chat-turn-prompt-facts';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import {
  chatTurnLaunchIntentDigest,
  ChatTurnWaitsForMainError,
  chatTurnLaunchRefused,
  heldByQueuedResume,
  isPairingRevokedRefusal,
  QueuedLaunchTriedAgainError,
  type QueueDispatch,
  type DaemonChatTurnAttemptKey,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnAttemptStopOutcome,
  DaemonChatTurnWithdrawnError,
  startsAgain,
  wentOnAs,
} from './chat-turn-launch';
import {
  queuedMessageStarter,
  requestStarter,
  sentByOther,
  startNoticeId,
} from './chat-turn-starter';
import { isRequestHeldToItsBots } from './bots-turn-origins';
import { coworkRowGetsSecrets, rowGetsServerValues } from './cowork-turn-gaps';
import { sentByScopedCaller } from './scoped-caller-families';

type Scope = DaemonChatTurnAttemptKey['scope'];

const UNREAD_RETRY_MS = 1_000;

function watcherWaitsForPayer(
  source: DaemonSessionReuseSource,
  chat: Scope & { readonly chatId: string },
  record: ChatTurnLaunchAttemptRecord,
): QueueDispatch['workHasOtherPayer'] {
  const billing = CoreChatTurnLaunchIntentSchema.safeParse(record.intent).data
    ?.billing;
  if (
    isBotProjectId(chat.projectId) ||
    billing?.from !== 'no_composer' ||
    billing.sender !== 'watcher-delivery'
  )
    return undefined;
  return ({ route, leaseId }) => {
    const live = source.hasLiveWork(chat)
      ? source.liveSettings(chat)
      : undefined;
    return (
      live !== undefined &&
      ((live.payer?.route ?? 'native_subscription') !==
        attestedRoutingRoute(route) ||
        live.payer?.leaseId !== leaseId)
    );
  };
}

function senderFactsOf(
  projectId: string,
  record: ChatTurnLaunchAttemptRecord,
  request: object,
  tab: ChatTab | undefined,
  delegateSent: (messageId: string) => boolean,
): Pick<
  Parameters<typeof daemonSessionReuseFor>[2],
  | 'request'
  | 'automatic'
  | 'startedByOther'
  | 'automationRun'
  | 'manualResume'
  | 'getsSecrets'
  | 'heldToItsBots'
  | 'getsServerValues'
> {
  const row = { ...record, request, starter: requestStarter(request) };
  return {
    request: { ...request },
    automatic: record.automatic === true,
    startedByOther: sentByOther(record),
    automationRun: record.automationRun === true,
    manualResume: record.manualResume === true,
    ...(tab && {
      getsSecrets: coworkRowGetsSecrets(tab, row),
      heldToItsBots: isRequestHeldToItsBots(
        projectId,
        tab,
        request,
        delegateSent,
      ),
      getsServerValues: rowGetsServerValues(tab, row),
    }),
  };
}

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

async function endsPersonsCodexWork(
  attempts: DaemonChatTurnAttempts,
  read: Awaited<ReturnType<typeof readView>> | undefined,
  scope: Scope,
  tab: Parameters<typeof queuedRowEndsPersonsCodexWork>[1],
  request: QueuedRequest,
  record: ChatTurnLaunchAttemptRecord,
): Promise<boolean> {
  const key = keyOf(scope, record);
  return queuedRowEndsPersonsCodexWork(
    { ...scope, chatId: record.chatId },
    tab,
    request,
    record,
    read?.view,
    async (_chat, launched, intent) =>
      attempts.codexOpening?.(
        { ...key, ...pinnedConnectionOf(record) },
        launched,
        intent,
      ),
    async () => {
      if (!read) return undefined;
      const held = await heldByQueuedResume(
        read.repository,
        key,
        record,
        read.view,
      );
      const denied =
        tab.kind === 'file' ? [] : oldWakeUpDenyRules(request, tab);
      return denied.length > 0
        ? { ...held, rules: [...(held.rules ?? []), ...denied] }
        : held;
    },
  );
}

function openedInMain(
  record: ChatTurnLaunchAttemptRecord,
): record is ChatTurnLaunchAttemptRecord &
  Required<Pick<ChatTurnLaunchAttemptRecord, 'claim'>> {
  return (
    record.queueEntryId !== undefined && record.claim?.host === 'electron_main'
  );
}

function openedAndOver(
  record: ChatTurnLaunchAttemptRecord,
  { mainHosted }: Pick<DaemonChatTurnAttempts, 'mainHosted'>,
): boolean {
  return (
    openedInMain(record) &&
    (record.state === 'ended' ||
      (record.state === 'accepted' &&
        mainHosted?.holdsRun(record.claim.turnRunId) !== true))
  );
}

type Dispatch = DaemonChatQueueExecutionSeam['dispatch'];
type DispatchOutcome = Exclude<Awaited<ReturnType<Dispatch>>, void>;

function dispatchOutcome(
  result: CoreChatTurnLaunchResult,
  owner: { readonly dispatchOwner: symbol; readonly operationEpoch: number },
): DispatchOutcome {
  switch (result.disposition) {
    case 'accepted':
      return { kind: 'accepted', ...owner };
    case 'main_hosted':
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

function inOwnChatScope(
  seam: DaemonChatQueueExecutionSeam,
): DaemonChatQueueExecutionSeam {
  return {
    ...seam,
    dispatch: (request, ...rest) =>
      runWorkflowScopeHostWork(
        [{ projectId: request.projectId, worktreeId: request.worktreeId }],
        () => seam.dispatch(request, ...rest),
      ),
    cancel: (target, ...rest) =>
      runWorkflowScopeHostWork(
        [{ projectId: target.projectId, worktreeId: target.worktreeId }],
        () => seam.cancel(target, ...rest),
      ),
  };
}

export class DaemonChatSessionLostError extends Error {
  override readonly name = 'DaemonChatSessionLostError';
  constructor() {
    super('This session can no longer be resumed.');
  }
}

function withdrawnOutcome(
  error: DaemonChatTurnWithdrawnError,
  owner: { readonly dispatchOwner: symbol; readonly operationEpoch: number },
): DispatchOutcome {
  return {
    kind: 'parked',
    blockedByTurnId: error.attempt.attemptRef,
    receiptGeneration: error.attempt.admissionGeneration,
    promptCommitted: true,
    queueEntryId: error.queueEntryId,
    queueRowUnsaved: true,
    ...owner,
  };
}

export const STOPPED_TURN_LIMIT_MS = 15_000;

export function createDaemonChatQueueExecution(options: {
  readonly attempts: DaemonChatTurnAttempts;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly ownership?: Pick<
    DaemonChatTurnOwnership,
    'state' | 'untilRunEnd' | 'dispatchStarted'
  >;
  readonly stoppedTurnLimitMs?: number;
  readonly offerToMain?: (
    target: Scope & { readonly chatId: string },
    record: ChatTurnLaunchAttemptRecord,
    text: string,
    facts: OfferFacts,
  ) => void;
  readonly onHeldForPayer?: (attemptRef: string) => void;
  readonly onTriedAgain?: (
    target: Scope & { readonly chatId: string },
    row: { readonly queueEntryId: string; readonly messageId: string },
    retryInMs: number | undefined,
  ) => void;
  readonly onWorkerAccepted?: (
    target: Scope & { readonly chatId: string },
    record: ChatTurnLaunchAttemptRecord,
    turnRunId: string,
  ) => void;
  readonly onUnconfirmedEnd?: (
    target: Scope & { readonly chatId: string },
    messageId: string,
    owner: { readonly dispatchOwner: symbol; readonly operationEpoch: number },
  ) => void;
  readonly keptSessions?: () => DaemonSessionReuseSource &
    Pick<DaemonClaudeKeptSessions, 'planLiveRun' | 'dropLiveRun'>;
  readonly onMainClaimed?: (
    target: Scope & { readonly chatId: string },
    record: ChatTurnLaunchAttemptRecord,
    turnRunId: string,
  ) => void;
}): DaemonChatQueueExecutionSeam {
  const { ownerAtSend, ownerForStandIn } = options.attempts;
  return inOwnChatScope({
    ...(ownerAtSend && {
      ownerAtEdit: (workspaceId, { worktreeId, chatId }) =>
        ownerAtSend(workspaceId, {
          scope: { projectId: workspaceId, worktreeId },
          chatId,
        }),
    }),
    ...(!ownerAtSend &&
      ownerForStandIn && {
        ownerAtEdit: ownerForStandIn,
        editsKeepAnyAttempt: true as const,
      }),
    ...(options.attempts.returnInterrupted && {
      returnInterrupted: options.attempts.returnInterrupted.bind(
        options.attempts,
      ),
    }),
    dispatch: async (
      request,
      _origin,
      _fromQueue,
      authorization,
      dispatchOptions,
    ) => {
      const scope = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      };
      const chat = (
        await options
          .getRepository()
          ?.getState(scope, { chatIds: [request.chatId] })
      )?.tabsFile.tabs.find(({ id }) => id === request.chatId);
      if (chat?.staleSessionDetected !== undefined)
        throw new DaemonChatSessionLostError();
      const record = await options.attempts.adoptQueued(request);
      if (!record?.queueEntryId) throw chatTurnLaunchRefused('not_admitted');
      const owner = {
        dispatchOwner: authorization?.dispatchOwner ?? Symbol('unowned'),
        operationEpoch: authorization?.operationEpoch ?? 0,
      };
      const rowEnded = {
        kind: 'refused' as const,
        reason: 'cancelled' as const,
        ...owner,
      };
      if (
        record.state === 'rejected' &&
        record.reason === 'delivery_unconfirmed'
      )
        return rowEnded;
      if (record.state === 'stopped') return rowEnded;
      if (record.state === 'rejected' && !record.claim) {
        if (isHiddenQueueRow(request)) return rowEnded;
        throw chatTurnLaunchRefused('harness_unavailable');
      }
      if (openedAndOver(record, options.attempts)) return rowEnded;
      const keptSessions =
        options.keptSessions?.() ?? daemonClaudeKeptSessions();
      const keptChat = { ...scope, chatId: request.chatId };
      keptSessions.dropLiveRun(keptChat, request.userMessageId);
      const answer = request.asyncQuestionId !== undefined;
      if (
        !record.queuedBehindHost ||
        (answer &&
          !record.pairedSender &&
          options.attempts.mainHosted?.offersServed)
      ) {
        const reuse = daemonSessionReuseFor(
          keptSessions,
          { ...scope, chatId: request.chatId },
          {
            intent: record.intent,
            tab: chat,
            ...senderFactsOf(
              scope.projectId,
              record,
              request,
              chat,
              (id) =>
                options.attempts.delegateSent?.(
                  { ...scope, chatId: request.chatId },
                  id,
                ) === true,
            ),
            account: daemonClaudeAccountNow(),
            serviceLogin: options.attempts.standInLogin?.(record.sentOwner),
            savedAgent: (model) => options.attempts.savedAgent?.(model),
            sendNow: request.useLiveSessionSettings === true,
          },
        );
        if (reuse?.kind === 'hold')
          throw new DaemonTurnHeldForBackgroundWorkError(reuse.changes);
        if (
          chat &&
          dispatchOptions?.runNow !== true &&
          hasPersonsCodexWork(keptChat) &&
          (await endsPersonsCodexWork(
            options.attempts,
            await readView(options.getRepository, scope).catch(() => undefined),
            scope,
            chat,
            request,
            record,
          ))
        )
          throw new DaemonTurnHeldForBackgroundWorkError([]);
        if (!record.queuedBehindHost && reuse?.kind === 'live')
          keptSessions.planLiveRun(
            keptChat,
            request.userMessageId,
            record.attemptRef,
          );
      }
      let result: CoreChatTurnLaunchResult;
      let retired = false;
      const workHasOtherPayer = watcherWaitsForPayer(
        keptSessions,
        keptChat,
        record,
      );
      const sent =
        request.useLiveSessionSettings === true
          ? noteSendingNow({ ...keptChat, messageId: record.messageId })
          : undefined;
      try {
        try {
          result = await options.attempts.launchQueued(
            keyOf(scope, record),
            record.queueEntryId,
            {
              attemptRef: record.attemptRef,
              ...(answer && { answer: true as const }),
              ...(workHasOtherPayer && { workHasOtherPayer }),
              ...(dispatchOptions?.checkRemotePairing && {
                checkRemotePairing: dispatchOptions.checkRemotePairing,
              }),
              onRetired: () => {
                retired = true;
              },
              reportHandoff: dispatchOptions?.reportHandoff,
              ...(dispatchOptions?.mayClaim && {
                mayClaim: dispatchOptions.mayClaim,
              }),
              ...(dispatchOptions?.runNow && { runNow: true as const }),
              onUnconfirmedEnd: () =>
                options.onUnconfirmedEnd?.(keptChat, record.messageId, owner),
            },
          );
        } finally {
          sent?.();
          keptSessions.dropLiveRun(keptChat, request.userMessageId);
        }
      } catch (error) {
        if (error instanceof DaemonChatTurnWithdrawnError) {
          if (error.waitFor)
            dispatchOptions?.waitForLaunch?.(error.waitFor, error.retryInMs);
          return withdrawnOutcome(error, owner);
        }
        if (isBillingExpectationRefusal(error))
          options.onHeldForPayer?.(record.attemptRef);
        if (error instanceof QueuedLaunchTriedAgainError)
          options.onTriedAgain?.(
            keptChat,
            {
              queueEntryId: record.queueEntryId,
              messageId: request.userMessageId,
            },
            error.retryInMs,
          );
        if (error instanceof ChatTurnWaitsForMainError && options.offerToMain) {
          const read = await readView(options.getRepository, scope).catch(
            () => undefined,
          );
          const { queueEntryId } = record;
          const triedAgainSoon = (): void =>
            options.onTriedAgain?.(
              keptChat,
              {
                queueEntryId,
                messageId: request.userMessageId,
              },
              UNREAD_RETRY_MS,
            );
          if (!read && options.attempts.mainHosted?.offersServed) {
            triedAgainSoon();
            throw error;
          }
          const newest =
            read?.view.forMessage(request.chatId, request.userMessageId) ??
            record;
          if (newest.state === 'admitted' && newest.queuedBehindHost) {
            const intent = CoreChatTurnLaunchIntentSchema.safeParse(
              newest.intent,
            );
            const state = await read?.repository
              .getState(scope, {
                chatIds: [request.chatId],
                ...(read.view.sessionBefore(newest)?.given && {
                  messageAnchor: { messageId: newest.messageId },
                }),
              })
              .catch(() => undefined);
            const tab = state?.tabsFile.tabs.find(
              ({ id }) => id === request.chatId,
            );
            const stored = state?.runtimeByChatId[
              request.chatId
            ]?.queuedMessages?.find(
              (each) => each.id === newest.queueEntryId,
            )?.request;
            const row = request as unknown as Readonly<Record<string, unknown>>;
            const fromAgent = queuedRowFromAgent(row, newest);
            const filesTooLarge = offerFilesTooLarge(row, newest);
            if (!tab && options.attempts.mainHosted?.offersServed) {
              triedAgainSoon();
              throw error;
            }
            const run =
              read && tab && intent.success
                ? mainHostedRunOf(read.view, newest, tab, intent.data)
                : undefined;
            const unfit =
              run?.unfit ?? (newest.manualResume ? 'resume' : undefined);
            options.offerToMain(
              { ...scope, chatId: request.chatId },
              newest,
              request.text,
              intent.success
                ? {
                    chat: {
                      ...offerChatFacts(
                        tab as Readonly<Record<string, unknown>> | undefined,
                        {
                          ...intent.data,
                          startFresh:
                            (tab
                              ? startsOver(tab, newest.messageId, intent.data)
                              : intent.data.startFresh) || undefined,
                        },
                      ),
                      ...(run?.staleHarness && {
                        staleHarness: run.staleHarness,
                      }),
                    },
                    storedVoice:
                      isVoiceHandoff(tab?.messages, newest.messageId, newest) ||
                      stored?.inputMode === 'voice' ||
                      row.inputMode === 'voice' ||
                      tab?.messages.some(
                        (message) =>
                          message.id === newest.messageId &&
                          message.inputMode === 'voice',
                      ),
                    sender: offerSenderFacts(row, newest, intent.data),
                    ...(fromAgent && { fromAgent }),
                    ...(filesTooLarge && { filesTooLarge }),
                    ...(unfit && { unfit }),
                    ...(run && { intent: run.intent }),
                  }
                : { ...(fromAgent && { fromAgent }) },
            );
          }
        }
        if (isHiddenQueueRow(request)) {
          const newest = await readView(options.getRepository, scope)
            .then(({ view }) =>
              view.forMessage(request.chatId, request.userMessageId),
            )
            .catch(() => undefined);
          if (newest?.state === 'rejected' && !newest.claim) return rowEnded;
        }
        const opened = await readView(options.getRepository, scope)
          .then(({ view }) =>
            view.forMessage(request.chatId, request.userMessageId),
          )
          .catch(() => undefined);
        if (opened && openedAndOver(opened, options.attempts)) return rowEnded;
        if (isPairingRevokedRefusal(error))
          return {
            kind: 'refused',
            reason: 'authorization',
            ...owner,
          };
        throw error;
      }
      if (retired) return rowEnded;
      if (result.disposition === 'accepted') {
        if (authorization)
          options.ownership?.dispatchStarted?.(
            { ...scope, chatId: request.chatId },
            authorization,
            result.turnRunId,
          );
        options.onWorkerAccepted?.(
          { ...scope, chatId: request.chatId },
          record,
          result.turnRunId,
        );
      }
      if (result.disposition === 'main_hosted' && record.queuedBehindHost)
        options.onMainClaimed?.(
          { ...scope, chatId: request.chatId },
          record,
          result.turnRunId,
        );
      if (authorization) return dispatchOutcome(result, owner);
      if (result.disposition === 'accepted') return undefined;
      const outcome = dispatchOutcome(result, owner);
      if (outcome.kind === 'failed') throw outcome.error;
      return outcome;
    },
    cancel: async (target, cancelOptions) => {
      const scope = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      };
      const chat = { ...scope, chatId: target.chatId };
      const { attempts, ownership } = options;
      const holder = ownership?.state?.(chat)?.current?.id;
      const read = async (): Promise<ChatTurnLaunchAttemptRecord[]> =>
        (await readView(options.getRepository, scope)).view
          .toLedger()
          .records.filter(({ chatId }) => chatId === target.chatId)
          .sort((a, b) => b.admissionGeneration - a.admissionGeneration);
      let newestFirst = await read();
      if (
        newestFirst.some(
          ({ state, attemptRef }) =>
            state === 'claimed' && !attempts.launching(attemptRef),
        )
      )
        newestFirst = await read();
      const live =
        newestFirst.find(
          ({ state, claim }) =>
            state === 'accepted' &&
            claim !== undefined &&
            (claim.host !== undefined ||
              attempts.holds(claim.turnRunId) !== false),
        ) ??
        newestFirst.find(
          ({ state, claim }) =>
            state === 'claimed' &&
            claim !== undefined &&
            attempts.holdsUnconfirmed?.(claim.turnRunId) === true,
        ) ??
        [...newestFirst]
          .reverse()
          .find(
            ({ state, attemptRef }) =>
              state === 'claimed' && attempts.launching(attemptRef),
          ) ??
        newestFirst.find(
          ({ state }) => state === 'claimed' || state === 'accepted',
        ) ??
        newestFirst.find(
          ({ state, queueEntryId }) =>
            state === 'admitted' && queueEntryId === undefined,
        );
      await cancelOptions?.confirmInterrupt?.();
      cancelOptions?.beforeInterrupt?.();
      if (!live) return;
      try {
        await attempts.stopQueued(
          keyOf(scope, live),
          `queue-stop:${randomUUID()}`,
          { keepWaiting: true, attemptRef: live.attemptRef },
        );
      } catch (error) {
        if (!isProviderStopRefusal(error)) throw error;
        const { claim } = live;
        if (
          !claim ||
          claim.host !== undefined ||
          attempts.holds(claim.turnRunId) !== false
        )
          throw chatTurnNotEndedError(error);
      }
      const run = holder ?? live.claim?.turnRunId;
      if (
        run !== undefined &&
        (await ownership?.untilRunEnd?.(
          chat,
          run,
          options.stoppedTurnLimitMs ?? STOPPED_TURN_LIMIT_MS,
        )) === false
      )
        throw chatTurnNotEndedError();
    },
    hasActiveProviderTurn: () => false,
    isChatSessionLost: (error) => error instanceof DaemonChatSessionLostError,
    waitsForMain: (error) =>
      error instanceof ChatTurnWaitsForMainError ||
      error instanceof QueuedLaunchTriedAgainError,
    isTurnHeldForBackgroundWork: (error) =>
      error instanceof DaemonTurnHeldForBackgroundWorkError,
  });
}

const OFFERED_STOPS_KEPT = 4_096;

export function withDaemonChatResumeOffers(
  attempts: DaemonChatTurnAttempts,
  options: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly resumes: StoppedTurnResumeService;
    readonly withdrawStopped?: (
      chat: Scope & { readonly chatId: string },
      messageId: string,
      attemptRef: string,
    ) => Promise<void>;
    readonly onError?: (error: unknown, context: string) => void;
    readonly forgetStoppedRow?: (
      target: Parameters<StoppedTurnResumeService['offer']>[0],
      queueEntryId: string,
      attemptRef: string,
    ) => void;
  },
): DaemonChatTurnAttempts {
  const offered = new Set<string>();
  const remember = (stopRequestId: string): void => {
    offered.add(stopRequestId);
    for (const oldest of offered) {
      if (offered.size <= OFFERED_STOPS_KEPT) break;
      offered.delete(oldest);
    }
  };
  const readStopped = async (
    scope: Scope,
    stopRequestId: string,
    outcome: DaemonChatTurnAttemptStopOutcome,
    locate: (
      view: ChatTurnLaunchAttemptsView,
    ) => ChatTurnLaunchAttemptRecord | undefined,
  ): Promise<void> => {
    const { view } = await readView(options.getRepository, scope);
    const record = locate(view);
    if (
      !record ||
      view.forMessage(record.chatId, record.messageId)?.attemptRef !==
        record.attemptRef
    )
      return;
    const chat = { ...scope, chatId: record.chatId };
    if (record.state === 'stopped') {
      const target = underOwnWorktreeId(chat);
      if (
        record.queueEntryId !== undefined &&
        ((record.claim && record.claim.host === undefined) ||
          startsAgain(view.toLedger().records, record))
      )
        options.forgetStoppedRow?.(
          target,
          record.queueEntryId,
          record.attemptRef,
        );
      else
        await options.withdrawStopped?.(
          target,
          record.messageId,
          record.attemptRef,
        );
    }
    if (
      outcome === 'stopped' &&
      !offered.has(stopRequestId) &&
      record.state === 'ended' &&
      record.outcome === 'cancelled' &&
      record.stopRequestId === stopRequestId &&
      record.intent &&
      record.claim?.host !== 'electron_main' &&
      !record.remoteBridge &&
      !record.agentSend &&
      !record.agentSent &&
      !record.scoped
    ) {
      remember(stopRequestId);
      options.resumes.offer(chat, record.messageId);
    }
  };
  const afterStop = async (
    ...args: Parameters<typeof readStopped>
  ): Promise<void> => {
    try {
      await readStopped(...args).catch(() => readStopped(...args));
    } catch (error) {
      options.onError?.(error, 'chat-turn-stop:resume-offer');
    }
  };
  return {
    ...attempts,
    stop: async (exact, context) => {
      const outcome = await attempts.stop(exact, context);
      if (outcome !== 'not_found')
        await afterStop(
          {
            projectId: exact.scope.workspaceId,
            worktreeId: exact.scope.worktreeId,
          },
          exact.stopRequestId,
          outcome,
          (view) => {
            const named = view.find(exact.attemptRef);
            return (named && wentOnAs(view, named)) ?? named;
          },
        );
      return outcome;
    },
    stopQueued: async (key, stopRequestId, stopOptions) => {
      const outcome = await attempts.stopQueued(
        key,
        stopRequestId,
        stopOptions,
      );
      if (
        outcome !== 'not_found' &&
        (stopOptions?.offerResume || stopOptions?.stopParked)
      )
        await afterStop(key.scope, stopRequestId, outcome, (view) =>
          stopOptions.attemptRef === undefined
            ? view.forMessage(key.chatId, key.messageId)
            : view.find(stopOptions.attemptRef),
        );
      return outcome;
    },
  };
}

function withoutMode(
  intent: CoreChatTurnLaunchIntent,
  host: unknown,
): CoreChatTurnLaunchIntent {
  return host
    ? { ...intent, approval: { ...intent.approval, mode: 'ask' } }
    : intent;
}

export function withDaemonAuthenticationPauses(
  attempts: DaemonChatTurnAttempts,
  options: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly memoryHeld: (
      target: Scope & { readonly chatId: string },
      rowId: string,
    ) => boolean;
    readonly checkoutPending: (
      scope: Scope,
      cwdRootId: string,
    ) => Promise<boolean>;
    readonly authenticationPauseOf: (
      target: Scope & { readonly chatId: string },
      saved?: string,
    ) => string | undefined;
  },
): DaemonChatTurnAttempts {
  return {
    ...attempts,
    launch: async (params, context) => {
      if (!context.caller.grants.includes('core.chat.write'))
        return attempts.launch(params, context);
      const { chatId, messageId, receipt } = params;
      const scope = underOwnWorktreeId({
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      });
      const unread = (error: unknown): never => {
        throw params.host ? mainClaimRefused('host_unavailable') : error;
      };
      const { repository, view } = await readView(
        options.getRepository,
        scope,
      ).catch(unread);
      const record = view.find(receipt.attemptRef);
      const stored = CoreChatTurnLaunchIntentSchema.safeParse(record?.intent);
      if (
        !params.host &&
        record?.queueEntryId &&
        stored.success &&
        stored.data.mode?.planMode
      ) {
        const { planMode, codexProposalMode } = stored.data.mode;
        params = {
          ...params,
          intent: keepQueuedCoworkPlan(scope, params.intent, {
            planMode,
            proposalMode: codexProposalMode ?? undefined,
          }),
        };
      }
      if (
        record?.state !== 'admitted' ||
        record.claim ||
        record.agentSend ||
        (params.host && runsOnlyHere(record)) ||
        record.queueEntryId === undefined ||
        record.chatId !== chatId ||
        record.messageId !== messageId ||
        record.admissionGeneration !== receipt.admissionGeneration ||
        !stored.success ||
        (!(params.host && record.queuedBehindHost) &&
          chatTurnLaunchIntentDigest(withoutMode(stored.data, params.host)) !==
            chatTurnLaunchIntentDigest(withoutMode(params.intent, params.host)))
      )
        return attempts.launch(params, context);
      await attempts.returnInterrupted?.(scope, chatId);
      const state = await repository
        .getState(scope, { chatIds: [chatId] })
        .catch(unread);
      const row = state.runtimeByChatId[chatId]?.queuedMessages?.find(
        ({ id }) => id === record.queueEntryId,
      );
      if (params.host && row && claimedRowIsAgents(row.request, record))
        return attempts.launch(params, context);
      const pause =
        row &&
        options.authenticationPauseOf(
          { ...scope, chatId },
          row.authenticationAttemptId,
        );
      if (pause === undefined) {
        const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
        if (params.host || !row || record.queuedBehindHost || !tab)
          return attempts.launch(params, context);
        const delegateSent = (id: string): boolean =>
          attempts.delegateSent?.({ ...scope, chatId }, id) === true;
        const held =
          options.memoryHeld({ ...scope, chatId }, record.queueEntryId) ||
          (await options.checkoutPending(scope, stored.data.cwdRootId)) ||
          daemonSessionReuseFor(
            daemonClaudeKeptSessions(),
            { ...scope, chatId },
            {
              intent: stored.data,
              tab,
              ...senderFactsOf(
                scope.projectId,
                record,
                row.request,
                tab,
                delegateSent,
              ),
              account: daemonClaudeAccountNow(),
              serviceLogin: attempts.standInLogin?.(record.sentOwner),
              savedAgent: (model) => attempts.savedAgent?.(model),
            },
          )?.kind === 'hold' ||
          (await endsPersonsCodexWork(
            attempts,
            { repository, view },
            scope,
            tab,
            row.request,
            record,
          ));
        const source = {
          ...record,
          request: row.request,
          starter: queuedMessageStarter(
            tab,
            messageId,
            row.request,
            delegateSent,
          ),
        };
        const toolsOnUse =
          !held && attempts.mainHosted?.offersServed
            ? await attempts.toolsOnUse?.(
                { ...record, scope },
                tab,
                stored.data,
                view,
                source,
              )
            : undefined;
        if (
          !held &&
          turnPreparationRefusal(toolsOnUse) === undefined &&
          (!attempts.mainHosted?.offersServed ||
            !queuedMainReason(
              scope,
              tab,
              stored.data,
              view,
              { ...source, toolsOnUse },
              row.request.asyncQuestionId !== undefined,
            ))
        )
          return attempts.launch(params, context);
      }
      if (params.host) {
        if (
          context.caller.interfaceKind !== 'desktop' ||
          !context.caller.grants.includes('core.chat.ingest') ||
          !context.lease
        )
          return attempts.launch(params, context);
        let marked = record.queuedBehindHost !== undefined;
        if (!marked)
          await repository.transactWith(
            scope,
            (_current, _revision, transaction) => {
              const view = transaction.turnLaunchAttempts;
              const latest = view?.find(record.attemptRef);
              if (
                !view ||
                latest?.state !== 'admitted' ||
                latest.claim ||
                latest.queueEntryId !== record.queueEntryId
              )
                return [];
              view.put({ ...latest, queuedBehindHost: 'electron_main' });
              marked = true;
              return [];
            },
            { source: 'renderer-command', chatIds: [chatId] },
          );
        if (!marked) return attempts.launch(params, context);
      }
      return {
        disposition: 'parked',
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        turnRunId: params.launchRequestId,
        durableRevision: record.revision,
        queueEntryId: record.queueEntryId,
        blockingTurnId:
          pause === undefined
            ? `queue:${record.queueEntryId}`
            : `sign-in-${pause}`,
        queueRevision: record.revision,
      };
    },
  };
}

const RESUMABLE = new Set(['ended', 'admitted', 'rejected', 'accept_failed']);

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
    billing,
    context,
  }) => {
    const { repository, view } = await readView(options.getRepository, scope);
    const newest = view.forMessage(chatId, userMessageId);
    const stopped = CoreChatTurnLaunchIntentSchema.safeParse(newest?.intent);
    if (
      !newest ||
      newest.scoped ||
      !stopped.success ||
      !RESUMABLE.has(newest.state) ||
      (newest.state === 'ended' && newest.outcome !== 'cancelled') ||
      newest.agentSend !== undefined ||
      newest.agentSent !== undefined
    )
      throw chatTurnLaunchRefused('not_admitted');
    if (newest.claim?.host === 'electron_main' || newest.remoteBridge)
      throw chatTurnLaunchRefused('host_unavailable');
    if (!isOffered()) return false;
    const intent = billing ? { ...stopped.data, billing } : stopped.data;
    let receipt:
      | { attemptRef: string; admissionGeneration: number }
      | undefined =
      newest.state === 'admitted' &&
      chatTurnLaunchIntentDigest(stopped.data) ===
        chatTurnLaunchIntentDigest(intent)
        ? {
            attemptRef: newest.attemptRef,
            admissionGeneration: newest.admissionGeneration,
          }
        : undefined;
    const continuesAutomated =
      newest.continuesAutomated === true || newest.automationRun === true;
    const hasStartNotice =
      continuesAutomated &&
      !receipt &&
      (await repository.hasMessage(
        scope,
        chatId,
        startNoticeId(userMessageId),
      ));
    if (!receipt)
      await repository.transactWith(
        scope,
        (current, _revision, transaction) => {
          const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
          if (
            tab &&
            tab.kind !== 'file' &&
            sentByScopedCaller(tab.messages, userMessageId)
          )
            throw chatTurnLaunchRefused('not_admitted');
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
            intent,
            ...(continuesAutomated && { continuesAutomated }),
            ...(newest.agentSessionRules && {
              agentSessionRules: newest.agentSessionRules,
            }),
            ...(newest.sentOwner && { sentOwner: newest.sentOwner }),
            ...(newest.automationRun && { automationRun: true as const }),
            ...(newest.automationGrants && {
              automationGrants: newest.automationGrants,
            }),
            ...(newest.hiddenContext && {
              hiddenContext: newest.hiddenContext,
            }),
            ...pinnedConnectionOf(newest),
            ...(newest.pendingSystemInstructionIds && {
              pendingSystemInstructionIds: newest.pendingSystemInstructionIds,
            }),
          });
          const message = tab?.messages.find(({ id }) => id === userMessageId);
          return hasStartNotice &&
            message?.userMessageSource === 'human' &&
            !message.continuesAutomated
            ? [
                {
                  type: 'message.upserted',
                  chatId,
                  message: { ...message, continuesAutomated: true as const },
                },
              ]
            : [];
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
        intent,
        revision: chatTurnLaunchRevisionOf(intent),
        _meta: { idempotencyKey: launchRequestId },
      },
      context,
    );
    if (result.disposition === 'rejected' || result.disposition === 'stopped')
      throw chatTurnLaunchRefused(result.reason);
    if (result.disposition === 'accept_failed')
      throw chatTurnLaunchRefused('harness_unavailable');
    isCurrent();
    return true;
  };
}
