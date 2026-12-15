import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { chatDisplayLabel } from '@canopy/protocol';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  type CanopyInstructionResult,
  type CoreChatTurnCancelAttempt,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { daemonToArchivedChatSummary } from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  listState,
  translateChatReadError,
} from './chat-host-reads';
import type { DaemonChatSearchEngine } from './chat-host-search';
import {
  attemptStopPeerRequired,
  readChatTurnLaunchReceipt,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';

/**
 * `core.chat.turn.cancel` on the daemon chat host (CAN-9199 S32a): the
 * exact-turn Stop (CAN-5485) for the cases the daemon owns today.
 *
 * - Fields: as the desktop core, only the user's Stop of one named turn is
 *   served. Another `reason` or a first-message cancel refuses
 *   `capability_unavailable` with `details.unsupported` before any I/O.
 * - Ownership: every call first asks the compiled rows whether the daemon
 *   owns the chat storage. While they keep Electron main the writer, the
 *   call refuses `capability_unavailable` with `details.reason: 'ownership'`
 *   before any I/O.
 * - Live fence, before every answer: a live daemon run of the named turn, or
 *   a begin of it still awaiting ledger admission, in ANY scope of the chat
 *   refuses `provider_stop` (`details.liveRun: 'daemon'`). So does the
 *   durable runtime's active turn of the open chat (`liveRun: 'durable'`).
 *   The fence runs again after every await, including a failed lookup or
 *   read, before any hand-back or failure is classified: a run that began
 *   meanwhile is never handed back to the in-process Stop.
 * - Scope lookup, as desktop's `scopesForChat` + `getState`: the scopes with
 *   a live or admitting daemon turn run of the chat, then the scopes the chat
 *   search index lists for it (live and archived rows, at most 20). A
 *   shared-container recipient scope is classified first and never read. A
 *   workflow scope is classified after the scope id checks and never read.
 *   Every other candidate passes S11b confinement and is read only when the
 *   repository already holds it loaded. An open chat wins over an archived
 *   copy, and the open chat whose active turn is the named one wins.
 * - Nothing is written: the lookup never starts the index's initial sync,
 *   and a scope the repository has not loaded is never read (a cold load may
 *   migrate, recover or promote storage). Either cold case hands back.
 * - Served: an archived chat (nothing runs: the archived summary) and an open
 *   chat with no live run of the named turn (the turn is already over: a
 *   fresh summary read after the check).
 * - Refused, `capability_unavailable` with `details.reason: 'action_unserved'`
 *   and `details.requires`:
 *   - `provider_stop`: the named turn runs (see the live fence). Stopping a
 *     provider turn needs the agent host's provider stop port (CAN-9909),
 *     which the daemon does not compose yet; the daemon never pretends to
 *     cancel. The desktop route answers in process only when Electron main
 *     runs the turn itself, and otherwise refuses typed.
 *   - `read_only_scope`: a candidate is a shared-container recipient scope,
 *     which the desktop answers read-only (CAN-8398/6501, unchanged).
 *   - `chat_scope`: a candidate scope the daemon does not serve (Bot,
 *     cowork, code review, plan explore, workflow scopes, unverified
 *     workspaces), so the desktop's answer may differ.
 *   - `loaded_state`: the search index is cold with no live candidate, or a
 *     candidate scope is not loaded in the daemon repository.
 *   The last three hand back to the in-process Stop, so no Stop that works
 *   today starts refusing.
 * - Otherwise: no candidate holds the chat answers `not_found`; a failed
 *   index lookup with no live candidate answers `unavailable`; candidate
 *   reads that all failed `unavailable` answer `unavailable`, any other
 *   failed reads `internal`. Messages are fixed, so no host path or storage
 *   message reaches the wire.
 *
 * - `attempt` (CAN-9909 8-C D4-Stop): the exact Stop of one launch attempt,
 *   from the launching desktop's proven peer only, adjudicated by the chat
 *   host's turn attempts before any scope lookup or live fence. The chat must
 *   be open in the attempt's scope; an attempt the chat's message does not
 *   hold answers `attemptStop: 'not_found'`. Without composed attempts it
 *   refuses `execution_uncomposed`.
 *
 * Electron main keeps the secret command and waiting secret request stops
 * (CAN-9055), the stopped-turn resume offer and the provider sessions: every
 * case that reaches them runs in process.
 */

/** The instructions this module registers, sorted. */
export const DAEMON_CHAT_TURN_CANCEL_OPERATIONS = [
  'core.chat.turn.cancel',
] as const;

export const DAEMON_CHAT_TURN_CANCEL_MODULE = 'core.daemon.chat-turn-cancel';

/** The search rows a lookup reads, as the desktop's `CHAT_SCOPE_LOOKUP_LIMIT`. */
export const DAEMON_CHAT_TURN_CANCEL_LOOKUP_LIMIT = 20;

/** What a refused cancel needs before the daemon can serve it. */
export const DAEMON_CHAT_TURN_CANCEL_REQUIRES = [
  'chat_scope',
  'loaded_state',
  'provider_stop',
  'read_only_scope',
] as const;
export type DaemonChatTurnCancelRequirement =
  (typeof DAEMON_CHAT_TURN_CANCEL_REQUIRES)[number];

/** The chat storage this module reads as its owner. */
const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

/** Durable runtime statuses with a turn under way, as the desktop's. */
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

/** The turn runs this module asks; the chat host's `CoreChatTurnRuns`. */
export type DaemonChatTurnCancelRuns = Pick<
  CoreChatTurnRuns,
  'findLive' | 'isAdmitting' | 'liveScopesForChat'
>;

export interface DaemonChatTurnCancelModuleOptions {
  /** The composed chat repository once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** The composed chat search engine once the chat host starts. */
  readonly getSearch: () =>
    | Pick<DaemonChatSearchEngine, 'scopesForChat'>
    | undefined;
  /** The composed turn runs once the chat host starts. */
  readonly getTurns: () => DaemonChatTurnCancelRuns | undefined;
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** The compiled ownership rows the chat host was composed with. */
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  /** Logs a lookup failure the call recovers from; never throws. */
  readonly onError?: (error: unknown, context: string) => void;
  /**
   * CAN-9199 CQ-2a: runs the answer under the found scope's deletion fence
   * (the params name no scope, so the host's module wrapper cannot); a
   * fenced scope refuses it.
   */
  readonly admitScope?: <T>(
    scope: ScopeKey,
    run: () => Promise<T>,
  ) => Promise<T>;
  /**
   * CAN-9199 CQ-2a: the host's admission around the composed module (scope
   * deletion fences, scope-load recovery), as the queue module takes it.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  /** CAN-9909 8-C D4-Stop: the chat host's turn attempts, when composed. */
  readonly turnAttempts?: DaemonChatTurnAttempts;
}

function unserved(field: string, reason: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Desktop chats do not serve these fields.',
    details: { unsupported: [field], reason },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

/** Where a `provider_stop` refusal saw the named turn run. */
export type DaemonChatTurnCancelLiveRun = 'daemon' | 'durable';

/** The typed refusal the desktop route classifies (see the module doc). */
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

/** A candidate the repository has not loaded: reading it could write. */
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

function isWorkflowScope(scope: ScopeKey): boolean {
  const worktree = scope.worktreeId.toLowerCase();
  return (
    scope.projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(scope.worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(scope.worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  );
}

/** The desktop's `archivedResult` over the daemon's archive entry. */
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

/** The desktop's `chatSummaryOf` over the daemon's state; null when not open. */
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

/** Whether the durable runtime says the named turn is under way. */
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

/** Why a candidate's read failed: a scope the daemon does not serve, or not. */
function isUnservedScopeError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'capability_unavailable' ||
      error.payload.kind === 'permission_denied')
  );
}

/** The hand-back a candidate read failure classifies as, if any. */
function handbackFor(error: unknown): 'chat_scope' | 'loaded_state' | null {
  if (error instanceof ColdScopeError) return 'loaded_state';
  return isUnservedScopeError(error) ? 'chat_scope' : null;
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

  /** Scope id checks, workflow refusal and S11b confinement; then the read. */
  const readCandidate = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    /** D4-Stop writes its attempt anyway, so it may load a cold scope. */
    load = false,
  ): Promise<ChatState> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid chat scope identifier.',
        retry: { kind: 'never' },
      });
    }
    if (isWorkflowScope(scope))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Workflow assistant chats are not managed here.',
        retry: { kind: 'never' },
      });
    let lifecycle: ReturnType<ChatStateV2Repository['getLifecycle']>;
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      // Resolving the scope's storage refuses an unserved scope typed.
      lifecycle = repository.getLifecycle(scope);
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    // A cold load may migrate, recover or promote storage: never from here,
    // except for D4-Stop, which writes the attempt anyway.
    if (lifecycle !== 'ready' && !load) throw new ColdScopeError();
    try {
      return await repository.getState(scope, { chatIds: [] });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  /** Whether a daemon run of this exact turn is live or admitting in `scope`. */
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

  /** Refuses `provider_stop` while a daemon run of the turn is live anywhere. */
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

  /** Live daemon runs first, then the search index, as the desktop's. */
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
    try {
      const search = options.getSearch();
      if (!search) throw notReady();
      for (const scope of await search.scopesForChat(
        chatId,
        DAEMON_CHAT_TURN_CANCEL_LOOKUP_LIMIT,
      ))
        scopes.set(`${scope.projectId}/${scope.worktreeId}`, scope);
    } catch (error) {
      // A run that began or reserved admission while the lookup was pending
      // wins over any hand-back: the in-process Stop would not stop it.
      assertNoDaemonRun(turns, chatId, turnId);
      // A cold index is not loaded yet: the desktop's own index answers.
      if (scopes.size === 0 && isColdIndexError(error))
        throw actionUnserved('loaded_state');
      // Without the index an untracked chat is unknown, not missing.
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

  /** Refuses `provider_stop` while the named turn runs anywhere it can see. */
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
    if (durableTurnRuns(state, chatId, turnId))
      throw actionUnserved('provider_stop', 'durable');
  };

  /** The chat's summary in `scope`, read as a candidate; hand-backs typed. */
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

  /** D4-Stop: before any scope lookup or live fence (step0-d2d5 §4). */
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
      const receipt = await readChatTurnLaunchReceipt(
        repository,
        scope,
        chatId,
        attempt.messageId,
      );
      const attemptStop =
        receipt?.attemptRef === attempt.attemptRef
          ? await attempts.stop(attempt, context)
          : 'not_found';
      // Read again after the Stop, so the reply carries its end.
      return { ...(await summaryIn(repository, scope, chatId)), attemptStop };
    };
    return options.admitScope ? options.admitScope(scope, run) : run();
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
    handlers: {
      queries: {},
      instructions: {
        'core.chat.turn.cancel': async (
          params,
          context,
        ): Promise<TurnCancelResult> => {
          // As the desktop core: only the user's Stop of one named turn.
          if (params.reason !== 'user')
            throw unserved('reason', `cancel_${params.reason}_unsupported`);
          if (params.attempt !== undefined) {
            if (!context.caller.grants.includes('core.chat.write'))
              throw attemptStopPeerRequired();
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
          // A live or admitting daemon run of the turn wins over any answer.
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
            // A shared-container recipient's scope is read-only on the
            // desktop (CAN-8398/6501): classified first, never read here.
            if (candidate.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
              readOnlyCandidate = true;
              continue;
            }
            let read: ChatState;
            try {
              read = await readCandidate(repository, candidate);
            } catch (error) {
              // A scope the daemon does not serve or has not loaded may hold
              // the chat: the desktop answers it. Any other failed read is
              // skipped, as the desktop skips a gone candidate.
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
                turnId
              )
                break;
            } else {
              const entry = read.archivesFile.archived.find(
                (item) => item.tab.id === chatId,
              );
              if (entry) archived ??= { state: read, scope: candidate, entry };
            }
          }
          // A run that began during the reads is refused before any answer.
          assertNoDaemonRun(turns, chatId, turnId);
          if (readOnlyCandidate) throw actionUnserved('read_only_scope');
          if (unservedCandidate) throw actionUnserved('chat_scope');
          if (coldCandidate) throw actionUnserved('loaded_state');
          if (!scope || !state) {
            // An archived chat runs no turn: nothing to stop.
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
          assertTurnNotRunning(turns, state, scope, chatId, turnId);
          const found = scope;
          const answer = async (): Promise<TurnCancelResult> => {
            // Read again after the check, so the reply is never stale and a
            // run that began meanwhile is refused rather than answered idle.
            let fresh: ChatState;
            try {
              fresh = await readCandidate(repository, found);
            } catch (error) {
              // A run that began or reserved admission during the failed read
              // wins over any hand-back or failure, as after the first reads.
              if (daemonRunsIn(turns, found, chatId, turnId))
                throw actionUnserved('provider_stop', 'daemon');
              assertNoDaemonRun(turns, chatId, turnId);
              // The same classification as the first read's (a scope that
              // went cold or unserved meanwhile hands back).
              const handback = handbackFor(error);
              if (handback) throw actionUnserved(handback);
              throw error;
            }
            assertTurnNotRunning(turns, fresh, found, chatId, turnId);
            const summary = daemonTurnCancelSummary(fresh, found, chatId);
            if (!summary) throw notFound();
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
