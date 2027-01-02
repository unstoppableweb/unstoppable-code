import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { canopyScopedCall } from '@canopy/core-runtime/node';
import type {
  ChatTurnRunRef,
  CoreChatTurnRuns,
} from '@canopy/core-runtime/node/agent/turns';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { StoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { chatDisplayLabel } from '@canopy/protocol';
import {
  CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION,
  CORE_INSTRUCTION_DEFINITIONS,
  chatResumedTurnStopRequestId,
  type CanopyInstructionResult,
  type CoreChatTurnCancelAttempt,
} from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE,
  type ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
  daemonToArchivedChatSummary,
} from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  listState,
  translateChatReadError,
} from './chat-host-reads';
import type { DaemonChatStopPressed } from './chat-host-sessions';
import type { DaemonChatTransientRetryHost } from './chat-host-transient-retry';
import type { DaemonChatSearchEngine } from './chat-host-search';
import {
  assertWorkflowTurnsOpen,
  namesWorkflowScope,
} from './chat-host-workflow-scopes';
import {
  stopDaemonTurnAttempt,
  stopDaemonTurnRun,
  stopUnconfirmed,
} from './chat-host-turn-cancel-stop';
import {
  attemptStopPeerRequired,
  isPressedStop,
  readChatTurnLaunchReceipt,
  unchangedDrain,
  wentOnAs,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnAttemptsOptions,
} from './chat-turn-launch';
import type { DaemonChatTurnPlaces } from './chat-turn-places';
import {
  SERVICE_RESTART_BLOCKER,
  type DaemonChatTurnLaunchGuard,
} from './chat-turn-split-lock';
import { stopWaitLimit } from './stop-wait-limit';
import { repairStoredTurnEnd } from './chat-turn-stored-end';
import { SCOPED_CALLER_FAMILIES } from './scoped-caller-families';

export const DAEMON_CHAT_TURN_CANCEL_OPERATIONS = [
  'core.chat.turn.cancel',
] as const;

export const DAEMON_CHAT_TURN_CANCEL_MODULE = 'core.daemon.chat-turn-cancel';

export const DAEMON_CHAT_TURN_CANCEL_LOOKUP_LIMIT = 20;

export const DAEMON_CHAT_TURN_CANCEL_REQUIRES = [
  'chat_scope',
  'loaded_state',
  'provider_stop',
  'read_only_scope',
] as const;
export type DaemonChatTurnCancelRequirement =
  (typeof DAEMON_CHAT_TURN_CANCEL_REQUIRES)[number];

const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

const ACTIVE_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

type TurnCancelResult = CanopyInstructionResult<'core.chat.turn.cancel'>;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ArchiveEntry = ChatState['archivesFile']['archived'][number];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export type DaemonChatTurnCancelRuns = Pick<
  CoreChatTurnRuns,
  'findLive' | 'isAdmitting' | 'liveScopesForChat'
> &
  Partial<Pick<CoreChatTurnRuns, 'control'>>;

export interface DaemonChatTurnCancelModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getSearch: () =>
    | Pick<DaemonChatSearchEngine, 'scopesForChat'>
    | undefined;
  readonly getTurns: () => DaemonChatTurnCancelRuns | undefined;
  readonly launchedScopes?: (
    chatId: string,
    turnId: string,
  ) => readonly ScopeKey[];
  readonly waitsForPlace?: DaemonChatTurnPlaces['isWaiting'];
  readonly isHeldForRestart?: DaemonChatTurnLaunchGuard['isHeldForRestart'];
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly admitScope?: <T>(
    scope: ScopeKey,
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  readonly turnAttempts?: DaemonChatTurnAttempts;
  readonly wakeQueue?: DaemonChatTurnAttemptsOptions['wakeQueue'];
  readonly retries?: Pick<
    DaemonChatTransientRetryHost,
    'stop' | 'owns' | 'scopesOf' | 'stoppedLaunchOf'
  >;
  readonly resumes?: Pick<
    StoppedTurnResumeService,
    'availableOffer' | 'openOffer'
  >;
  readonly noteStopPressed?: DaemonChatStopPressed;
}

function unserved(field: string, reason: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Desktop chats do not serve these fields.',
    details: { unsupported: [field], reason },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export type DaemonChatTurnCancelLiveRun = 'daemon' | 'durable';

export function actionUnserved(
  requires: DaemonChatTurnCancelRequirement,
  liveRun?: DaemonChatTurnCancelLiveRun,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The daemon does not serve this chat turn cancel.',
    details: {
      reason: 'action_unserved',
      requires,
      ...(liveRun === undefined ? {} : { liveRun }),
    },
    retry: { kind: 'never' },
  });
}

class ColdScopeError extends Error {
  constructor() {
    super('The chat scope is not loaded.');
    this.name = 'ColdScopeError';
  }
}

const notFound = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'not_found',
    message: 'The chat was not found.',
    retry: { kind: 'never' },
  });

export function daemonArchivedTurnCancelResult(
  state: ChatState,
  scope: ScopeKey,
  entry: ArchiveEntry,
  now: number,
): TurnCancelResult {
  const chat = daemonToArchivedChatSummary(entry, now);
  return {
    chatId: chat.chatId,
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
    title: chatDisplayLabel({
      customTitle: chat.customTitle,
      fallback: chat.title,
    }),
    state: 'archived',
    revision: state.tabsFile.revision ?? 0,
    ...(chat.providerType === undefined
      ? {}
      : { providerId: chat.providerType }),
    ...(chat.model === undefined ? {} : { modelId: chat.model }),
    createdAt: chat.createdAt,
    updatedAt: chat.archivedAt,
  };
}

export function daemonTurnCancelSummary(
  state: ChatState,
  scope: ScopeKey,
  chatId: string,
): TurnCancelResult | null {
  const tab = state.tabsFile.tabs.find((item) => item.id === chatId);
  if (!tab) return null;
  const runtime = state.runtimeByChatId[chatId];
  return {
    chatId: tab.id,
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
    title: chatDisplayLabel({
      customTitle: tab.customTitle,
      fallback: tab.title,
    }),
    state: listState(runtime?.status),
    revision: state.tabsFile.revision ?? 0,
    ...(tab.providerType === undefined ? {} : { providerId: tab.providerType }),
    ...(tab.model === undefined ? {} : { modelId: tab.model }),
    createdAt: tab.createdAt,
    updatedAt:
      runtime?.lastActivityAt === undefined
        ? tab.createdAt
        : new Date(runtime.lastActivityAt).toISOString(),
  };
}

function durableTurnRuns(
  state: ChatState,
  chatId: string,
  turnId: string,
): boolean {
  const runtime = state.runtimeByChatId[chatId];
  return (
    runtime !== undefined &&
    runtime.activeTurn?.userMessageId === turnId &&
    ACTIVE_RUNTIME_STATUSES.has(runtime.status)
  );
}

const QUEUED_LAUNCH_WAIT_MS = 1_000;

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function stopOfQueued(
  state: ChatState,
  attempts: ChatTurnLaunchAttemptsView,
  chatId: string,
  turnId: string,
  isHeldNow: boolean,
): 'end' | 'refuse' | 'leave' | 'wait' {
  const runtime = state.runtimeByChatId[chatId];
  const row = runtime?.queuedMessages?.find(
    ({ request }) => request.userMessageId === turnId,
  );
  if (row?.dispatching === true) return 'wait';
  const isActive = durableTurnRuns(state, chatId, turnId);
  const isIdle =
    runtime !== undefined &&
    row !== undefined &&
    runtime.turn?.current === undefined &&
    !RUNNING_STATUSES.has(runtime.status);
  const wasHeld = attempts
    .toLedger()
    .records.some(
      (record) =>
        record.chatId === chatId &&
        record.blockingTurnId === SERVICE_RESTART_BLOCKER &&
        (record.state === 'parked' || record.state === 'stopped'),
    );
  if (
    isIdle &&
    (isHeldNow ||
      wasHeld ||
      (isActive && runtime.queuedMessageIds[0] === row.id))
  )
    return 'end';
  return isHeldNow || isActive ? 'refuse' : 'leave';
}

function isUnservedScopeError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'capability_unavailable' ||
      error.payload.kind === 'permission_denied')
  );
}

function handbackFor(error: unknown): 'chat_scope' | 'loaded_state' | null {
  if (error instanceof ColdScopeError) return 'loaded_state';
  return isUnservedScopeError(error) ? 'chat_scope' : null;
}

function isProviderStopRefusal(error: unknown): boolean {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.kind !== 'capability_unavailable'
  )
    return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'requires') === 'provider_stop'
  );
}

function isUnavailableError(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable'
  );
}

function isColdIndexError(error: unknown): boolean {
  if (!isUnavailableError(error)) return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'index_cold'
  );
}

const REFUSED_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  'rejected',
  'accept_failed',
]);

function resumedFrom(
  view: ChatTurnLaunchAttemptsView,
  origin: ChatTurnLaunchAttemptRecord,
): ChatTurnLaunchAttemptRecord | undefined {
  const next = view
    .toLedger()
    .records.filter(
      (record) =>
        record.chatId === origin.chatId &&
        record.messageId === origin.messageId &&
        record.eventNamespace === origin.eventNamespace &&
        record.admissionGeneration > origin.admissionGeneration &&
        !REFUSED_ATTEMPT_STATES.has(record.state),
    )
    .sort((a, b) => a.admissionGeneration - b.admissionGeneration)[0];
  return next?.queueEntryId === undefined &&
    (!next?.claim || next.claim.launchRequestId.startsWith('resume-'))
    ? next
    : undefined;
}

const isLiveAttempt = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.state === 'admitted' ||
  record.state === 'claimed' ||
  record.state === 'accepted';

const stoppedAttempt = (record: ChatTurnLaunchAttemptRecord): boolean =>
  (record.state === 'stopped' ||
    (record.state === 'ended' && record.outcome === 'cancelled')) &&
  record.stopRequestId !== undefined;

function attemptToStop(
  view: ChatTurnLaunchAttemptsView,
  chatId: string,
  attempt: CoreChatTurnCancelAttempt,
): ChatTurnLaunchAttemptRecord | undefined {
  const named = view.find(attempt.attemptRef);
  if (
    !named ||
    named.chatId !== chatId ||
    named.messageId !== attempt.messageId ||
    named.eventNamespace !== attempt.eventNamespace ||
    named.admissionGeneration !== attempt.admissionGeneration ||
    (attempt.unlessQueued && named.queueEntryId !== undefined) ||
    (named.claim &&
      attempt.launchRequestId !== undefined &&
      named.claim.launchRequestId !== attempt.launchRequestId) ||
    (named.claim &&
      named.claim.turnRunId !== attempt.turnRunId &&
      !(
        attempt.launchRequestId === named.claim.launchRequestId &&
        attempt.turnRunId === attempt.launchRequestId &&
        (named.state === 'parked' ||
          named.state === 'ended' ||
          named.state === 'stopped')
      ))
  )
    return undefined;
  if (named.wake)
    return attempt.runningOnly && named.state !== 'accepted'
      ? undefined
      : named;
  let reached = named.state === 'parked' ? unchangedDrain(view, named) : named;
  if (!reached) return undefined;
  const returned = wentOnAs(view, reached);
  if (
    returned &&
    (isLiveAttempt(returned) ||
      returned.state === 'parked' ||
      returned.stopRequestId === attempt.stopRequestId ||
      (attempt.stopRequestId ===
        chatResumedTurnStopRequestId(attempt.attemptRef) &&
        stoppedAttempt(returned)))
  )
    reached = returned;
  if (attempt.runningOnly && (reached.state !== 'accepted' || !reached.claim))
    return undefined;
  if (
    attempt.stopRequestId ===
      chatResumedTurnStopRequestId(attempt.attemptRef) &&
    stoppedAttempt(reached) &&
    reached.stopRequestId !== attempt.stopRequestId
  )
    return resumedFrom(view, reached) ?? reached;
  return stoppedAttempt(reached) ||
    view.forMessage(chatId, reached.messageId) === reached
    ? reached
    : undefined;
}

export function createDaemonChatTurnCancelModule(
  options: DaemonChatTurnCancelModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;

  const requireDaemonOwner = (): void => {
    for (const namespace of CHAT_NAMESPACES) {
      if (!evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'The daemon does not own chat storage under the current ownership rows.',
          details: { reason: 'ownership', namespace },
          retry: { kind: 'never' },
        });
    }
  };

  const notReady = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      message: 'The daemon chat state host is not ready.',
      retry: { kind: 'never' },
    });

  const checkCandidate = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    load = false,
  ): Promise<void> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid chat scope identifier.',
        retry: { kind: 'never' },
      });
    }
    assertWorkflowTurnsOpen(scope);
    let lifecycle: ReturnType<ChatStateV2Repository['getLifecycle']>;
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      lifecycle = repository.getLifecycle(scope);
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    if (lifecycle !== 'ready' && !load) throw new ColdScopeError();
  };

  const readCandidate = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    load = false,
  ): Promise<ChatState> => {
    await checkCandidate(repository, scope, load);
    try {
      return await repository.getState(scope, { chatIds: [] });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const daemonRunsIn = (
    turns: DaemonChatTurnCancelRuns | undefined,
    scope: ScopeKey,
    chatId: string,
    turnId: string,
  ): boolean => {
    if (!turns) return false;
    const key = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId,
    };
    return (
      turns.findLive(key, turnId) !== null || turns.isAdmitting(key, turnId)
    );
  };

  const assertNoDaemonRun = (
    turns: DaemonChatTurnCancelRuns | undefined,
    chatId: string,
    turnId: string,
  ): void => {
    for (const scope of turns?.liveScopesForChat(chatId) ?? [])
      if (
        daemonRunsIn(
          turns,
          { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
          chatId,
          turnId,
        )
      )
        throw actionUnserved('provider_stop', 'daemon');
  };

  const assertNothingHandedOver = (chatId: string, turnId: string): void => {
    if (options.turnAttempts?.handedOverScopes?.(chatId, turnId).length)
      throw actionUnserved('provider_stop', 'daemon');
  };

  const candidateScopes = async (
    chatId: string,
    turnId: string,
    turns: DaemonChatTurnCancelRuns | undefined,
  ): Promise<ScopeKey[]> => {
    const scopes = new Map<string, ScopeKey>();
    for (const scope of turns?.liveScopesForChat(chatId) ?? [])
      scopes.set(`${scope.workspaceId}/${scope.worktreeId}`, {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      });
    const addLaunched = (): void => {
      for (const scope of [
        ...(options.launchedScopes?.(chatId, turnId) ?? []),
        ...(options.retries?.scopesOf(chatId, turnId) ?? []),
      ])
        scopes.set(`${scope.projectId}/${scope.worktreeId}`, scope);
    };
    addLaunched();
    try {
      const search = options.getSearch();
      if (!search) throw notReady();
      for (const scope of await search.scopesForChat(
        chatId,
        DAEMON_CHAT_TURN_CANCEL_LOOKUP_LIMIT,
      ))
        scopes.set(`${scope.projectId}/${scope.worktreeId}`, scope);
    } catch (error) {
      assertNoDaemonRun(turns, chatId, turnId);
      addLaunched();
      if (scopes.size === 0 && isColdIndexError(error))
        throw actionUnserved('loaded_state');
      if (scopes.size === 0)
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'The chat lookup is unavailable.',
            retry: { kind: 'same_request', delayMs: 1_000 },
          },
          error,
        );
      options.onError?.(error, 'chat-turn-cancel:scope-lookup');
    }
    return [...scopes.values()];
  };

  const assertTurnNotRunning = (
    turns: DaemonChatTurnCancelRuns | undefined,
    state: ChatState,
    scope: ScopeKey,
    chatId: string,
    turnId: string,
  ): void => {
    if (daemonRunsIn(turns, scope, chatId, turnId))
      throw actionUnserved('provider_stop', 'daemon');
    assertNoDaemonRun(turns, chatId, turnId);
    assertNothingHandedOver(chatId, turnId);
    if (durableTurnRuns(state, chatId, turnId))
      throw actionUnserved('provider_stop', 'durable');
  };

  const summaryIn = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
  ): Promise<TurnCancelResult> => {
    let state: ChatState;
    try {
      state = await readCandidate(repository, scope, true);
    } catch (error) {
      const handback = handbackFor(error);
      if (handback) throw actionUnserved(handback);
      throw error;
    }
    const summary = daemonTurnCancelSummary(state, scope, chatId);
    if (!summary) throw notFound();
    return summary;
  };

  const summaryAfterStop = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<TurnCancelResult> => {
    const summary = await summaryIn(repository, scope, chatId);
    const underWay =
      summary.state !== 'running' &&
      summary.state !== 'awaiting_user' &&
      options.turnAttempts
        ?.handedOverScopes?.(chatId, messageId)
        .some(
          ({ projectId, worktreeId }) =>
            projectId === scope.projectId && worktreeId === scope.worktreeId,
        ) === true;
    return { ...summary, ...(underWay && { state: 'running' as const }) };
  };

  const liveDaemonRun = (
    turns: DaemonChatTurnCancelRuns | undefined,
    chatId: string,
    turnId: string,
  ): ChatTurnRunRef | null => {
    for (const scope of turns?.liveScopesForChat(chatId) ?? []) {
      const run = turns?.findLive(scope, turnId);
      if (run) return run;
    }
    return null;
  };

  const stopBegunRun = async (
    repository: ChatStateV2Repository,
    turns: DaemonChatTurnCancelRuns | undefined,
    chatId: string,
    turnId: string,
  ): Promise<TurnCancelResult | undefined> => {
    if (!turns?.control) return undefined;
    const runs = turns;
    const run = liveDaemonRun(runs, chatId, turnId);
    if (!run) return undefined;
    const scope: ScopeKey = {
      projectId: run.scope.workspaceId,
      worktreeId: run.scope.worktreeId,
    };
    if (
      scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
      namesWorkflowScope(scope)
    )
      return undefined;
    const stop = async (): Promise<TurnCancelResult> => {
      options.noteStopPressed?.({ ...scope, chatId }, turnId);
      await stopDaemonTurnRun(
        {
          control: (turnRunId, control, idempotencyKey) =>
            runs.control?.(turnRunId, control, idempotencyKey) ?? null,
        },
        run,
        turnId,
        () => runs.findLive(run.scope, turnId)?.turnRunId === run.turnRunId,
      );
      return summaryIn(repository, scope, chatId);
    };
    return options.admitScope ? options.admitScope(scope, stop) : stop();
  };

  const endRetries = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
    messageId: string,
    turnRunId?: string,
  ): Promise<void> => {
    const { retries, turnAttempts } = options;
    if (!retries) return;
    const target = { ...scope, chatId };
    retries.stop(target, messageId, turnRunId);
    const launched = retries.stoppedLaunchOf(target, messageId);
    if (launched !== undefined && turnAttempts)
      await stopDaemonTurnAttempt(
        turnAttempts,
        repository,
        scope,
        chatId,
        launched,
      ).catch((error: unknown) => {
        if (!isProviderStopRefusal(error)) throw error;
      });
  };

  const stopLaunchedTurn = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
    turnId: string,
  ): Promise<TurnCancelResult | undefined> => {
    const attempts = options.turnAttempts;
    if (!attempts) return undefined;
    const underWay = (): boolean =>
      options
        .launchedScopes?.(chatId, turnId)
        .some(
          (at) =>
            at.projectId === scope.projectId &&
            at.worktreeId === scope.worktreeId,
        ) === true;
    const stopNamed = async (): Promise<TurnCancelResult | undefined> => {
      if (
        attempts
          .desktopScopes(chatId, turnId)
          .some(
            (at) =>
              at.projectId === scope.projectId &&
              at.worktreeId === scope.worktreeId,
          )
      )
        throw actionUnserved('provider_stop', 'daemon');
      let outcome: Awaited<ReturnType<typeof stopDaemonTurnAttempt>>;
      try {
        outcome = await stopDaemonTurnAttempt(
          attempts,
          repository,
          scope,
          chatId,
          turnId,
          () =>
            options.waitsForPlace?.({ scope, chatId, messageId: turnId }) ===
            true,
        );
      } catch (error) {
        if (!isProviderStopRefusal(error)) throw error;
        outcome = 'not_found';
      }
      if (outcome === 'main_hosted')
        throw actionUnserved('provider_stop', 'daemon');
      if (outcome === 'queued') {
        const decide = async (): Promise<'wait' | 'leave' | 'end'> => {
          const isHeldNow =
            (await options.isHeldForRestart?.({ ...scope, chatId })) === true;
          await checkCandidate(repository, scope, true);
          const [stored, ledger] = await Promise.all([
            repository.getState(scope, { chatIds: [] }),
            repository.getTurnLaunchAttempts(scope),
          ]).catch((error: unknown) => translateChatReadError(error, 'list'));
          const view = new ChatTurnLaunchAttemptsView(ledger, 0);
          const answer = stopOfQueued(stored, view, chatId, turnId, isHeldNow);
          const launching = underWay();
          if (answer === 'wait' || (isHeldNow && launching)) return 'wait';
          if (launching || answer === 'refuse') throw stopUnconfirmed();
          if (answer === 'leave') return answer;
          const latest = view.forMessage(chatId, turnId);
          if (
            (latest?.state !== 'parked' && latest?.state !== 'admitted') ||
            daemonRunsIn(options.getTurns(), scope, chatId, turnId)
          )
            throw stopUnconfirmed();
          return 'end';
        };
        let answer = await decide();
        if (answer === 'leave') return undefined;
        if (answer === 'wait') {
          const limit = stopWaitLimit(
            QUEUED_LAUNCH_WAIT_MS,
            new AbortController().signal,
          );
          const expired = limit.over.then((): never => {
            throw stopUnconfirmed();
          });
          try {
            do {
              await Promise.race([delay(50), expired]);
              answer = await Promise.race([decide(), expired]);
            } while (answer === 'wait');
            if (answer !== 'end') throw stopUnconfirmed();
          } finally {
            limit.clear();
          }
        }
        outcome = await stopDaemonTurnAttempt(
          attempts,
          repository,
          scope,
          chatId,
          turnId,
          () => true,
        );
        if (outcome !== 'stopped') throw stopUnconfirmed();
      }
      if (outcome === 'not_found' && underWay()) {
        const receipt = await readChatTurnLaunchReceipt(
          repository,
          scope,
          chatId,
          turnId,
        );
        if (
          receipt !== undefined ||
          !attempts.stopUnrecorded({ scope, chatId, messageId: turnId })
        )
          throw stopUnconfirmed();
        outcome = 'stopped';
      }
      if (!underWay()) {
        const repaired = await repairStoredTurnEnd(
          repository,
          scope,
          chatId,
          turnId,
          now(),
          underWay,
          {
            offersServed: attempts.mainHosted?.offersServed !== false,
            heldByAnother: (record) =>
              attempts.turnRuns?.({ scope, ...record }) === true,
            onError: options.onError,
            wakeQueue: options.wakeQueue,
          },
        ).catch((error: unknown) => {
          throw stopUnconfirmed(error);
        });
        if (outcome === 'not_found' && !repaired) return undefined;
      }
      return summaryAfterStop(repository, scope, chatId, turnId);
    };
    const stop = async (): Promise<TurnCancelResult | undefined> => {
      options.noteStopPressed?.({ ...scope, chatId }, turnId);
      await endRetries(repository, scope, chatId, turnId);
      try {
        return await stopNamed();
      } finally {
        options.retries?.stop({ ...scope, chatId }, turnId);
      }
    };
    return options.admitScope ? options.admitScope(scope, stop) : stop();
  };

  const stopAttempt = async (
    chatId: string,
    attempt: CoreChatTurnCancelAttempt,
    context: CanopyHandlerContext,
  ): Promise<TurnCancelResult> => {
    requireDaemonOwner();
    const repository = options.getRepository();
    if (!repository) throw notReady();
    const attempts = options.turnAttempts;
    if (!attempts)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'An attempt-bound Stop requires live turn execution, which is not composed on this daemon.',
        details: { reason: 'execution_uncomposed' },
        retry: { kind: 'never' },
      });
    const scope = {
      projectId: attempt.scope.workspaceId,
      worktreeId: attempt.scope.worktreeId,
    };
    const run = async (): Promise<TurnCancelResult> => {
      await summaryIn(repository, scope, chatId);
      const readView = async (): Promise<ChatTurnLaunchAttemptsView> =>
        new ChatTurnLaunchAttemptsView(
          await repository.getTurnLaunchAttempts(scope),
          0,
        );
      const stop = (
        record: ChatTurnLaunchAttemptRecord,
      ): ReturnType<DaemonChatTurnAttempts['stop']> =>
        attempts.stop(
          {
            ...attempt,
            ...(record.queueEntryId &&
              record.attemptRef !== attempt.attemptRef && {
                drainedFrom: attempt.attemptRef,
              }),
            attemptRef: record.attemptRef,
            admissionGeneration: record.admissionGeneration,
            turnRunId: record.claim?.turnRunId ?? attempt.turnRunId,
          },
          context,
        );
      let reached = attemptToStop(await readView(), chatId, attempt);
      let attemptStop: Awaited<ReturnType<DaemonChatTurnAttempts['stop']>> =
        reached ? await stop(reached) : 'not_found';
      for (
        let tries = 0;
        reached && tries < CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE;
        tries += 1
      ) {
        const view = await readView();
        const latest = view.find(reached.attemptRef);
        const goesOn =
          latest !== undefined &&
          latest.requeuedAs === undefined &&
          (latest.state === 'parked' || isLiveAttempt(latest));
        if (
          attemptStop !== 'not_found' &&
          (attemptStop !== 'already_settled' ||
            (latest?.requeuedAs === undefined && !goesOn))
        )
          break;
        const next = attemptToStop(view, chatId, attempt);
        if (
          (!next && goesOn) ||
          (next?.attemptRef === reached.attemptRef &&
            next.revision === reached.revision)
        )
          break;
        reached = next;
        if (next) attemptStop = await stop(next);
      }
      const target = { ...scope, chatId };
      const after = await readView();
      const left =
        attemptStop === 'not_found' || !reached
          ? undefined
          : after.find(reached.attemptRef);
      const returned = left && wentOnAs(after, left);
      const ended =
        attemptStop === 'stopped' && returned?.stopRequestId !== undefined
          ? returned
          : left;
      const unrecorded =
        !reached &&
        after.find(attempt.attemptRef) === undefined &&
        after.forMessage(chatId, attempt.messageId) === undefined &&
        attempts.stopUnrecorded(
          { scope, chatId, messageId: attempt.messageId },
          attempt,
        );
      if (unrecorded) attemptStop = 'stopped';
      if (ended || unrecorded)
        await endRetries(
          repository,
          scope,
          chatId,
          attempt.messageId,
          ended?.claim?.turnRunId ?? attempt.turnRunId,
        );
      const next =
        ended && stoppedAttempt(ended) ? resumedFrom(after, ended) : undefined;
      const resumeOpen =
        ended !== undefined &&
        (options.resumes?.openOffer(target) === attempt.messageId ||
          (next !== undefined && isLiveAttempt(next)));
      const resumable =
        attemptStop === 'stopped' &&
        options.resumes?.availableOffer(target) === attempt.messageId;
      return {
        ...(await summaryAfterStop(
          repository,
          scope,
          chatId,
          attempt.messageId,
        )),
        attemptStop,
        ...(resumable && {
          resumableTurn: { userMessageId: attempt.messageId },
        }),
        ...(ended && {
          reachedAttempt: {
            attemptRef: ended.attemptRef,
            admissionGeneration: ended.admissionGeneration,
            turnRunId: ended.claim?.turnRunId ?? attempt.turnRunId,
            resumeOpen,
          },
        }),
      };
    };
    const pressed = isPressedStop(attempt);
    if (pressed && context.caller.grants.includes('core.chat.write'))
      options.noteStopPressed?.({ ...scope, chatId }, attempt.messageId);
    const releases = pressed
      ? [
          attempts.holdChildren?.(attempt.turnRunId),
          attempts.holdMessage?.({ scope, chatId }, attempt.messageId),
        ]
      : [];
    try {
      return await (options.admitScope
        ? options.admitScope(scope, run)
        : run());
    } finally {
      for (const release of releases) release?.();
    }
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_TURN_CANCEL_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.turn.cancel':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'],
      },
      streams: {},
    },
    schemaRevisions: {
      'core.chat.turn.cancel': CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.turn.cancel': async (
          params,
          context,
        ): Promise<TurnCancelResult> => {
          if (params.reason !== 'user')
            throw unserved('reason', `cancel_${params.reason}_unsupported`);
          if (
            !context.caller.grants.includes('core.chat.write') &&
            !(
              params.attempt !== undefined &&
              canopyScopedCall(context, SCOPED_CALLER_FAMILIES.stop)
            )
          )
            throw attemptStopPeerRequired();
          if (params.attempt !== undefined) {
            try {
              validateId(params.chatId, 'chatId');
            } catch {
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                message: 'Invalid chat identifier.',
                retry: { kind: 'never' },
              });
            }
            return stopAttempt(params.chatId, params.attempt, context);
          }
          if (params.firstMessage !== undefined || params.turnId === undefined)
            throw unserved('firstMessage', 'first_message_unsupported');
          const { chatId, turnId } = params;
          try {
            validateId(chatId, 'chatId');
            validateId(turnId, 'turnId');
          } catch {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid chat or turn identifier.',
              retry: { kind: 'never' },
            });
          }
          requireDaemonOwner();
          const repository = options.getRepository();
          if (!repository) throw notReady();
          const turns = options.getTurns();
          const stoppedRun = await stopBegunRun(
            repository,
            turns,
            chatId,
            turnId,
          );
          if (stoppedRun) return stoppedRun;
          assertNoDaemonRun(turns, chatId, turnId);

          let scope: ScopeKey | undefined;
          let state: ChatState | undefined;
          let archived:
            | { state: ChatState; scope: ScopeKey; entry: ArchiveEntry }
            | undefined;
          let readOnlyCandidate = false;
          let unservedCandidate = false;
          let coldCandidate = false;
          const readErrors: unknown[] = [];
          for (const candidate of await candidateScopes(
            chatId,
            turnId,
            turns,
          )) {
            if (candidate.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
              readOnlyCandidate = true;
              continue;
            }
            let read: ChatState;
            try {
              read = await readCandidate(repository, candidate);
            } catch (error) {
              const handback = handbackFor(error);
              if (handback === 'chat_scope') unservedCandidate = true;
              else if (handback === 'loaded_state') coldCandidate = true;
              else readErrors.push(error);
              continue;
            }
            if (read.tabsFile.tabs.some((tab) => tab.id === chatId)) {
              scope = candidate;
              state = read;
              if (
                read.runtimeByChatId[chatId]?.activeTurn?.userMessageId ===
                  turnId ||
                options
                  .launchedScopes?.(chatId, turnId)
                  .some(
                    (running) =>
                      running.projectId === candidate.projectId &&
                      running.worktreeId === candidate.worktreeId,
                  ) ||
                options.retries?.owns({ ...candidate, chatId }, turnId)
              )
                break;
            } else {
              const entry = read.archivesFile.archived.find(
                (item) => item.tab.id === chatId,
              );
              if (entry) archived ??= { state: read, scope: candidate, entry };
            }
          }
          assertNoDaemonRun(turns, chatId, turnId);
          if (
            readOnlyCandidate ||
            unservedCandidate ||
            coldCandidate ||
            !scope ||
            !state
          )
            assertNothingHandedOver(chatId, turnId);
          if (readOnlyCandidate) throw actionUnserved('read_only_scope');
          if (unservedCandidate) throw actionUnserved('chat_scope');
          if (coldCandidate) throw actionUnserved('loaded_state');
          if (!scope || !state) {
            if (archived)
              return daemonArchivedTurnCancelResult(
                archived.state,
                archived.scope,
                archived.entry,
                now(),
              );
            if (readErrors.length > 0 && readErrors.every(isUnavailableError))
              throw new CanopyOperationError(
                {
                  kind: 'unavailable',
                  message: 'Chat state is unavailable.',
                  retry: { kind: 'same_request', delayMs: 1_000 },
                },
                readErrors[0],
              );
            if (readErrors.length > 0)
              throw new CanopyOperationError(
                {
                  kind: 'internal',
                  message: 'Chat state read failed.',
                  retry: { kind: 'never' },
                },
                readErrors[0],
              );
            throw notFound();
          }
          if (
            options.turnAttempts &&
            !daemonRunsIn(turns, scope, chatId, turnId)
          ) {
            const stoppedLaunch = await stopLaunchedTurn(
              repository,
              scope,
              chatId,
              turnId,
            );
            if (stoppedLaunch) return stoppedLaunch;
          }
          assertTurnNotRunning(turns, state, scope, chatId, turnId);
          const found = scope;
          const answer = async (): Promise<TurnCancelResult> => {
            let fresh: ChatState;
            try {
              fresh = await readCandidate(repository, found);
            } catch (error) {
              if (daemonRunsIn(turns, found, chatId, turnId))
                throw actionUnserved('provider_stop', 'daemon');
              assertNoDaemonRun(turns, chatId, turnId);
              assertNothingHandedOver(chatId, turnId);
              const handback = handbackFor(error);
              if (handback) throw actionUnserved(handback);
              throw error;
            }
            assertTurnNotRunning(turns, fresh, found, chatId, turnId);
            const summary = daemonTurnCancelSummary(fresh, found, chatId);
            if (!summary) throw notFound();
            options.retries?.stop({ ...found, chatId }, turnId);
            return summary;
          };
          return options.admitScope
            ? options.admitScope(found, answer)
            : answer();
        },
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
