import { randomUUID } from 'node:crypto';
import type { MemorySearchFact } from '@canopy/protocol/memory';
import { statSync } from 'node:fs';
import {
  ChatTurnStateHandoff,
  type ChatTurnStateScope,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-state-handoff';
import {
  chatIngestStorageMoved,
  admitChatIngestIdentity,
  ChatStorageIdentity,
  type ChatIngestIdentity,
  type ChatStorageIdentityResolver,
} from '@canopy/core-runtime/node/chat/state/services/chat-ingest-identity';
import { createChatTurnHandoffCommits } from '@canopy/core-runtime/node/chat/state/services/chat-turn-handoff-commit';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  createProviderEventRuntime,
  isCreditRefusalEvent,
  UNFINISHED_RUNTIME_STATUSES,
  visualResolverForEvent,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import {
  createProviderEventIngestEngine,
  isHostOnlyPeerProviderEvent,
  isHostOnlyProviderEventData,
  type ProviderEventFrame,
  type ProviderEventIngestEngine,
  type ProviderEventIngestEngineResult,
  type ProviderEventIngestHost,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-ingest';
import { REPLACED_SESSION_MOVED } from '@canopy/core-runtime/node/chat/state/services/provider-event-reducer';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { TurnDiffData } from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import {
  applyTrustedEventMetadata,
  shouldResumeAutoArchivedChat,
} from '@canopy/desktop-shared/node/lib/chat-trusted-event-metadata';
import {
  isClaudeChildFrame,
  isCodexSubagentFollowupEvent,
  isCodexSubagentTerminalEvent,
  isPlanHandoffResult,
  isRootAgentContinuationEvent,
  isRootTerminalChatEventData,
  isTerminalChatEventData,
  isUserAbortResult,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { classifyProviderRunEvent } from '@canopy/desktop-shared/node/lib/provider-run-reconciliation';
import {
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  getProviderForModel,
  isSetAutoArchiveRequestedEventData,
} from '@canopy/desktop-shared/types';
import type { CanopyAuthFailureEventData } from '@canopy/protocol/auth-recovery';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import {
  CoreChatInputDeliveryObserveParamsSchema,
  WORKER_AGENT_HARNESSES,
  type WorkerAgentHarness,
  type WorkerAgentTurnEvent,
  MAIN_HOSTED_OFFERS_SERVED,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell/input-delivery';
import { markedByQuit } from './chat-host-reconcile';
import { chatScopeStorageIdentity } from './chat-host-scope';
import type {
  ChatTurnLaunchAttemptGiven,
  ChatTurnRunOutcome,
} from './chat-host-ports';
import {
  daemonRunEndMutations,
  emptiedTurn,
  incompleteRunEndMutations,
  replacedMarkMutations,
} from './chat-turn-end-status';
import {
  daemonChatWakeEndMutations,
  daemonChatWakeOutcome,
  daemonChatWakeTimerEndMutations,
} from './chat-turn-wake';
import { daemonTurnTimerEndMutations } from './chat-turn-wait-timer';
import { settleWorkerTurnEnd } from './chat-host-requeue';
import { commitInputDelivery } from './chat-input-delivery-commit';
import {
  createClaudeSessionSaver,
  type ClaudeTurnRun,
} from './chat-turn-claude-session';
import {
  createSeededSessionSaver,
  type SeededSessionRun,
} from './chat-turn-owed-seed';
import type { DaemonChatMainHosted } from './chat-turn-main-hosted';
import type { DaemonChatTurnOwnership } from './chat-turn-ownership';
import type { DaemonBotTurnEnds } from './bots-turn-end';
import { auditSessionOf } from './chat-turn-run-audit-frames';

export function namedWakeEnd(data: unknown, turnRunId: string): unknown {
  return isRecord(data) &&
    data.parent_tool_use_id == null &&
    isRootTerminalChatEventData(data, undefined)
    ? { ...data, canopy_execution_turn_id: turnRunId }
    : data;
}

export { applyTrustedEventMetadata };

type WrittenProvider = WorkerAgentHarness;
type SessionRecordedProvider = Extract<WrittenProvider, 'claude' | 'codex'>;

const PENDING_LIMIT = 1_024;
const IN_FLIGHT_LIMIT = 4_096;
export const DAEMON_WORKER_STEER_PUBLISHED = false;

const DELIVERY_EVENT = CoreChatInputDeliveryObserveParamsSchema.shape.event;

const MAIN_STEERING_READ_MS = 1_000;
const FRAME_RETRY_DELAYS_MS = [100, 500, 2_000];
export const DAEMON_CHAT_TURN_FRAME_DRAIN_TIMEOUT_MS = 60_000;

const recordsSession = (
  provider: WrittenProvider,
): provider is SessionRecordedProvider =>
  provider === 'claude' || provider === 'codex';

const hostOnlyFrame = (provider: WrittenProvider, data: unknown): boolean =>
  recordsSession(provider)
    ? isHostOnlyProviderEventData(data)
    : isHostOnlyPeerProviderEvent({ data, providerType: provider });

export const DAEMON_CHAT_TURN_FRAME_DROPS = [
  'not_accepted',
  'provider_unserved',
  'pending_overflow',
  'run_ended',
  'identity_unresolved',
  'refused',
  'not_applied',
  'ingest_failed',
  'host_only',
  'run_mismatch',
  'drain_timeout',
] as const;
export type DaemonChatTurnFrameDrop =
  (typeof DAEMON_CHAT_TURN_FRAME_DROPS)[number];

const LOSING_DROPS: ReadonlySet<DaemonChatTurnFrameDrop> = new Set([
  'provider_unserved',
  'pending_overflow',
  'identity_unresolved',
  'refused',
  'ingest_failed',
  'drain_timeout',
]);

export interface DaemonChatTurnFrameWriterCounts {
  readonly written: number;
  readonly trusted: number;
  readonly dropped: Readonly<Record<DaemonChatTurnFrameDrop, number>>;
}

class SteeringEnded extends Error {
  override readonly name = 'SteeringEnded';
}

class TurnNotHeldError extends Error {
  override readonly name = 'TurnNotHeldError';
}

export function isTurnNotHeldError(error: unknown): boolean {
  return error instanceof TurnNotHeldError;
}

export interface DaemonChatTurnFrameRun {
  readonly storageDirectory?: string;
  sessionUnsaved(): { readonly over: string | null } | undefined;
  storageCurrent(): boolean;
  ingest(
    frame: ProviderEventFrame & { mutationId: string },
  ): Promise<ProviderEventIngestEngineResult>;
  ordered<T>(work: () => Promise<T>): Promise<T>;
  frame(event: WorkerAgentTurnEvent): void;
  accept(): void;
  promptMoved?(): Promise<void> | undefined;
  refuse(): void;
  drain(
    outcome?: ChatTurnRunOutcome,
    endStoredByCaller?: boolean,
  ): Promise<void> | undefined;
  incomplete(): boolean;
  creditRefused?(): boolean;
}

export interface DaemonChatTurnWrittenRun extends DaemonChatTurnFrameRun {
  authFailure(failure: CanopyAuthFailureEventData): Promise<void>;
  turnDiff(diff: TurnDiffData): Promise<void>;
}

export interface DaemonCodexChildTurn {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly turnRunId: string;
  readonly storedProvider?: 'ollama';
}

export interface DaemonChatTurnFrameWriter {
  countUnheld(): void;
  open(run: {
    readonly peerSessionId?: string;
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly chatId: string;
    readonly messageId: string;
    readonly queued?: boolean;
    readonly turnRunId: string;
    readonly queuedAttempt?: {
      readonly attemptRef: string;
      readonly admissionGeneration: number;
    };
    readonly providerId: string;
    readonly storedProvider?: 'ollama';
    readonly given?: ChatTurnLaunchAttemptGiven;
    readonly wake?: true;
    readonly steering?: () => Promise<ChatSteeringCapabilities | undefined>;
    readonly claude?: Omit<ClaudeTurnRun, 'chatId' | 'turnRunId'>;
    readonly seededSession?: SeededSessionRun;
  }): DaemonChatTurnWrittenRun;
  childFrame(turn: DaemonCodexChildTurn, payload: unknown): void;
  counts(): DaemonChatTurnFrameWriterCounts;
  saved(limit: Promise<unknown>): Promise<boolean>;
}

const { runtimeForEvent, canFollowSettledProviderTurn } =
  createProviderEventRuntime({
    CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
    isClaudeChildFrame,
    isCodexSubagentFollowupEvent,
    isCodexSubagentTerminalEvent,
    isPlanHandoffResult,
    isRootAgentContinuationEvent,
    isRootTerminalChatEventData,
    isSetAutoArchiveRequestedEventData,
    isUserAbortResult,
  });

export const daemonChatStorageIdentityResolver: ChatStorageIdentityResolver = {
  resolve: (scope) => {
    const storageDirectory = chatScopeStorageIdentity(scope);
    const { dev, ino } = statSync(storageDirectory, { bigint: true });
    return {
      storage: ChatStorageIdentity.forToken(`${dev}:${ino}`),
      storageDirectory,
    };
  },
};

function writtenProvider(providerId: string): WrittenProvider | undefined {
  return WORKER_AGENT_HARNESSES.find((provider) => provider === providerId);
}

function isHelperResult(data: unknown): boolean {
  return (
    isRecord(data) && data.type === 'result' && data.parent_tool_use_id != null
  );
}

function endsRootTurn(data: unknown): boolean {
  return isTerminalChatEventData(data) && !isHelperResult(data);
}

function endOfRun(data: unknown, turnRunId: string): unknown {
  return isRecord(data) && !isHelperResult(data)
    ? { ...data, canopy_execution_turn_id: turnRunId }
    : data;
}

function chatEventData(provider: WrittenProvider, payload: unknown): unknown {
  if (provider !== 'codex') return payload;
  return isRecord(payload) && payload.type === 'codex'
    ? payload
    : { type: 'codex', event: payload };
}

export function createDaemonChatTurnFrameWriter(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly ownership: DaemonChatTurnOwnership;
  readonly holder?: ProviderEventIngestHost['holder'];
  readonly toolsNamespace: string | undefined;
  readonly storage?: ChatStorageIdentityResolver;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly drainTimeoutMs?: number;
  readonly offersServed?: boolean;
  readonly botTurnEnds?: DaemonBotTurnEnds;
  readonly recordCutOff?: DaemonChatMainHosted['recordCutOff'];
}): DaemonChatTurnFrameWriter {
  const now = options.now ?? Date.now;
  const drainTimeoutMs =
    options.drainTimeoutMs ?? DAEMON_CHAT_TURN_FRAME_DRAIN_TIMEOUT_MS;
  const storage = options.storage ?? daemonChatStorageIdentityResolver;
  const toolNames =
    options.toolsNamespace === undefined
      ? undefined
      : buildInjectedToolNamesForBrand({
          tools: { namespace: options.toolsNamespace },
        });
  const claudeVisualTools: ReadonlySet<string> = new Set(
    toolNames ? [toolNames.claude.showVisual] : [],
  );
  const codexVisualTools: ReadonlySet<string> = new Set(
    toolNames ? [toolNames.codex.showVisual] : [],
  );
  const report = (error: unknown, context: string): void => {
    try {
      options.onError?.(error, context);
    } catch {}
  };
  const repository = (): ChatStateV2Repository => {
    const current = options.getRepository();
    if (!current) throw new Error('The chat host has not started.');
    return current;
  };
  let written = 0;
  let trusted = 0;
  const unsaved = new Set<() => Promise<void>>();
  let resets = 0;
  const steeringByChat = new Map<
    string,
    {
      readonly turnRunId: string;
      readonly messageId: string;
      readonly caps: ChatSteeringCapabilities;
    }
  >();
  const askByChat = new Map<
    string,
    {
      readonly turnRunId: string;
      readonly messageId: string;
      readonly ask: () => Promise<ChatSteeringCapabilities | undefined>;
      readonly late: (caps: ChatSteeringCapabilities) => void;
      asks: number;
    }
  >();
  const codexThreads = new Map<string, string>();
  const lastRunWrite = new Map<string, () => Promise<void>>();
  const outsideRun = new WeakSet<object>();
  const chatKey = (
    scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    },
    chatId: string,
  ): string => JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
  const dropped = Object.fromEntries(
    DAEMON_CHAT_TURN_FRAME_DROPS.map((reason) => [reason, 0]),
  ) as Record<DaemonChatTurnFrameDrop, number>;
  const drop = (reason: DaemonChatTurnFrameDrop, count = 1): void => {
    dropped[reason] += count;
  };

  const commits = createChatTurnHandoffCommits({
    repository,
    turnHandoff: () => handoff,
    now,
    turnOwnership: (scope) => options.ownership.port.getSnapshot(scope),
    warn: (message, context) =>
      report(context ?? new Error(message), `chat-turn-frames:${message}`),
  });
  const handoff: ChatTurnStateHandoff = new ChatTurnStateHandoff({
    load: async (scope) =>
      (
        await repository().getState(
          { projectId: scope.projectId, worktreeId: scope.worktreeId },
          { chatIds: [] },
        )
      ).runtimeByChatId[scope.chatId]?.turn,
    commit: (snapshot) => commits.commitHandoffSnapshot(snapshot),
    now,
    onError: (error) => report(error, 'chat-turn-frames:turn-handoff'),
  });

  const rejected = new Set<string>();
  const engine: ProviderEventIngestEngine = createProviderEventIngestEngine({
    storage,
    ...(options.holder && { holder: options.holder }),
    repository,
    commits,
    turns: {
      now,
      receipt: (scope: ChatTurnStateScope) => options.ownership.state?.(scope),
      stageStop: (scope, turnId, endedAt, persisted) =>
        handoff.stageStop(scope, turnId, endedAt, persisted),
      stagedSnapshot: (stage) => handoff.stagedSnapshot(stage),
      turnRecordsNow: (scope) => handoff.snapshotNow(scope)?.turnRecords ?? [],
      retainedTerminalTurns: () => undefined,
      turnOwnership: (scope) => options.ownership.port.getSnapshot(scope),
      classifyProviderRunEvent,
      isRootTerminalChatEventData: (data, codexRootThreadId) =>
        !isHelperResult(data) &&
        isRootTerminalChatEventData(data, codexRootThreadId),
      isSetAutoArchiveRequestedEventData,
      getProviderForModel,
      chatTabHasStarted: (tab) =>
        (tab.transcript?.messageCount ??
          tab.transcript?.committedMessageCount ??
          tab.messages.length) > 0,
      applyTrustedEventMetadata,
      shouldResumeAutoArchivedChat,
      runtimeForEvent: (current, data, at, ...rest) =>
        isRecord(data) && outsideRun.has(data)
          ? {
              ...(current ?? { status: 'idle', queuedMessageIds: [] }),
              lastActivityAt: at,
            }
          : runtimeForEvent(current, data, at, ...rest),
      canFollowSettledProviderTurn,
    },
    isTerminalChatEventData,
    capabilities: (frame) => {
      const key = chatKey(frame, frame.chatId);
      if (
        endsRootTurn(frame.data) &&
        !isCodexSubagentTerminalEvent(frame.data, codexThreads.get(key))
      )
        return Promise.resolve(undefined);
      const held = steeringByChat.get(key);
      if (held && held.messageId === frame.turnUserMessageId)
        return Promise.resolve(held.caps);
      const asked = askByChat.get(key);
      if (
        !asked ||
        (frame.turnUserMessageId !== undefined &&
          frame.turnUserMessageId !== asked.messageId)
      )
        return Promise.resolve(undefined);
      const read = (asked.asks += 1);
      const answer = asked.ask().catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      return Promise.race([
        answer,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(undefined);
          }, MAIN_STEERING_READ_MS);
          timer.unref?.();
        }),
      ]).finally(() => {
        clearTimeout(timer);
        if (timedOut)
          void answer.then((caps) => {
            if (caps && read === asked.asks) asked.late(caps);
          });
      });
    },
    visualAdmission: (frame) => ({
      resolveToolKey: visualResolverForEvent(
        frame,
        claudeVisualTools,
        codexVisualTools,
      ),
    }),
    settleAbandonedTurns: () => undefined,
    resolveInputHistory: () => undefined,
    observe: {
      rejected: ({ mutationId }, reason) => {
        if (mutationId !== undefined && reason !== REPLACED_SESSION_MOVED)
          rejected.add(mutationId);
      },
      effectFailed: (_frame, error) => report(error, 'chat-turn-frames:effect'),
      storageDiagnostic: (_frame, diagnostic) =>
        report(diagnostic.error, `chat-turn-frames:${diagnostic.kind}`),
    },
  });

  return {
    countUnheld: () => drop('not_accepted'),
    open: ({
      scope,
      chatId,
      messageId,
      queued,
      turnRunId,
      queuedAttempt,
      providerId,
      storedProvider,
      given,
      peerSessionId,
      wake,
      steering: askMain,
      claude,
      seededSession,
    }) => {
      const provider = writtenProvider(providerId);
      const runDropped: Partial<Record<DaemonChatTurnFrameDrop, number>> = {};
      let lostRows = false;
      const dropRun = (
        reason: DaemonChatTurnFrameDrop,
        count = 1,
        loses = LOSING_DROPS.has(reason),
      ): void => {
        if (count <= 0) return;
        drop(reason, count);
        lostRows ||= loses;
        runDropped[reason] = (runDropped[reason] ?? 0) + count;
      };
      const summarize = (): void => {
        const reasons = Object.entries(runDropped).map(
          ([reason, count]) => `${reason}=${count}`,
        );
        if (reasons.length > 0)
          report(
            new Error('A run dropped frames.'),
            `chat-turn-frames:dropped:${reasons.join(',')}`,
          );
        for (const reason of DAEMON_CHAT_TURN_FRAME_DROPS)
          delete runDropped[reason];
      };
      let phase: 'pending' | 'accepted' | 'refused' = 'pending';
      let ended = false;
      let overflowed = false;
      let abandoned = false;
      let diffTaken = false;
      let creditRefused = false;
      const noteTurnEnd = (data: unknown): void => {
        if (endsRootTurn(data)) creditRefused = isCreditRefusalEvent(data);
      };
      let identity = peerSessionId
        ? admitChatIngestIdentity(storage, scope, chatId)
        : undefined;
      const pending: WorkerAgentTurnEvent[] = [];
      let chain: Promise<void> = Promise.resolve();
      let inFlight = 0;
      let promptMoved: Promise<void> | undefined;
      const lastWrite = (): Promise<void> => chain;
      const enter = (): void => {
        inFlight += 1;
        unsaved.add(lastWrite);
      };
      const leave = (): void => {
        inFlight -= 1;
        if (inFlight === 0) unsaved.delete(lastWrite);
      };
      function ordered<T>(work: () => Promise<T>): Promise<T> {
        if (ended || phase !== 'accepted' || !peerSessionId)
          return Promise.reject(new TurnNotHeldError('The turn is not held.'));
        if (inFlight >= IN_FLIGHT_LIMIT) {
          dropRun('pending_overflow');
          return Promise.reject(
            new Error('The turn has too many pending frames.'),
          );
        }
        enter();
        const result = chain.then(() => {
          if (abandoned) {
            dropRun('drain_timeout');
            throw new TurnNotHeldError(
              'The turn ended while waiting for delivery.',
            );
          }
          return work();
        });
        chain = result.then(leave, leave);
        return result;
      }
      let failing = false;
      const ingestWithRetries = async (
        frame: ProviderEventFrame,
        admitted: ChatIngestIdentity,
      ): Promise<ProviderEventIngestEngineResult> => {
        for (let tries = 0; ; tries += 1)
          try {
            const result = await engine.ingest(frame, {
              origin: 'host',
              identity: admitted,
            });
            failing = false;
            return result;
          } catch (error) {
            const delay = FRAME_RETRY_DELAYS_MS[tries];
            if (failing || abandoned || delay === undefined) {
              failing = true;
              throw error;
            }
            report(error, 'chat-turn-frames:ingest-retry');
            await new Promise<void>((resolve) => {
              setTimeout(resolve, delay);
            });
            if (abandoned) throw error;
          }
      };
      const ingest = async (
        frame: ProviderEventFrame,
        admitted: ChatIngestIdentity,
        isTrusted: boolean,
      ): Promise<void> => {
        if (abandoned) return dropRun('drain_timeout');
        try {
          let result: ProviderEventIngestEngineResult;
          let before: number;
          do {
            before = resets;
            result = await ingestWithRetries(frame, admitted);
          } while (
            isTrusted &&
            !abandoned &&
            result.outcome === 'not-applied' &&
            resets !== before
          );
          if (result.outcome === 'refused')
            dropRun(
              'refused',
              1,
              !(
                result.reason === 'frame_kind_not_served' &&
                result.kind === 'visual_unadmitted'
              ),
            );
          else if (result.outcome === 'not-applied')
            dropRun('not_applied', 1, rejected.delete(frame.mutationId ?? ''));
          else if (isTrusted) trusted += 1;
          else written += 1;
        } catch (error) {
          dropRun('ingest_failed');
          report(error, 'chat-turn-frames:ingest');
        }
      };
      const finishRuntime = async (
        admitted: ChatIngestIdentity,
        outcome: ChatTurnRunOutcome,
      ): Promise<void> => {
        if (abandoned || chatIngestStorageMoved(storage, admitted)) return;
        await repository().transactWith(
          admitted.scope,
          async (current, _revision, tx) => {
            const runtime = current.runtimeByChatId[chatId];
            if (
              abandoned ||
              options.ownership.state?.({ ...scope, chatId })?.current?.id !==
                turnRunId ||
              chatIngestStorageMoved(storage, admitted)
            )
              return [];
            const attempts = tx.turnLaunchAttempts;
            const queued =
              queuedAttempt && attempts?.forMessage(chatId, messageId);
            const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
            if (
              queuedAttempt &&
              (!queued ||
                queued.attemptRef !== queuedAttempt.attemptRef ||
                queued.admissionGeneration !==
                  queuedAttempt.admissionGeneration ||
                queued.claim?.turnRunId !== turnRunId ||
                queued.claim.consuming !== true ||
                (queued.state !== 'claimed' &&
                  queued.state !== 'accepted' &&
                  queued.state !== 'ended') ||
                markedByQuit(tab, messageId, queued))
            )
              return [];
            const settled = settleWorkerTurnEnd(
              current,
              chatId,
              messageId,
              tx.turnLaunchAttempts,
              now(),
              options.offersServed ?? MAIN_HOSTED_OFFERS_SERVED,
            );
            const inputs = settled.mutations;
            if (
              !runtime ||
              (runtime.activeTurn?.userMessageId ??
                (wake ? messageId : undefined)) !== messageId ||
              runtime.turn?.current ||
              !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status)
            )
              return settled.runtime
                ? [
                    ...inputs,
                    {
                      type: 'runtime.patched',
                      chatId,
                      runtime: UNFINISHED_RUNTIME_STATUSES.includes(
                        settled.runtime.status,
                      )
                        ? settled.runtime
                        : { ...settled.runtime, status: 'queued' },
                    },
                  ]
                : inputs;
            const record = wake
              ? tx.turnLaunchAttempts?.forRun(chatId, turnRunId)
              : tx.turnLaunchAttempts?.forMessage(chatId, messageId);
            const recorded =
              (record?.claim?.turnRunId === turnRunId &&
                record.state === 'ended' &&
                record.outcome) ||
              (outcome === 'interrupted' &&
              !wake &&
              record?.claim?.turnRunId === turnRunId &&
              record.stopRequestId !== undefined
                ? 'cancelled'
                : outcome);
            const end = wake
              ? daemonChatWakeEndMutations
              : daemonRunEndMutations;
            const effective = wake
              ? daemonChatWakeOutcome(record, outcome, lostRows)
              : recorded === 'completed' && lostRows
                ? 'failed'
                : recorded;
            const incomplete =
              recorded === 'completed' && effective === 'failed';
            const lost = lostRows && { transcriptIncomplete: true as const };
            const at = now();
            const ends = end(settled.state, chatId, messageId, effective, at);
            if (queued && queuedAttempt && queued.state !== 'ended') {
              const patch = ends.find(
                (mutation) => mutation.type === 'tab.metadata_patched',
              );
              const saved =
                patch?.type === 'tab.metadata_patched'
                  ? patch.patch.turnEnds?.[messageId]
                  : undefined;
              attempts?.put({
                ...queued,
                ...lost,
                workerEnd: {
                  ...queuedAttempt,
                  turnRunId,
                  outcome:
                    incomplete &&
                    !emptiedTurn(
                      settled.state.runtimeByChatId[chatId],
                      messageId,
                      recorded,
                    )
                      ? recorded
                      : (saved?.outcome ?? recorded),
                },
              });
            }
            if (
              !queuedAttempt &&
              !wake &&
              record?.state === 'claimed' &&
              record.claim?.turnRunId === turnRunId &&
              record.claim.host === undefined
            )
              attempts?.put({
                ...record,
                ...lost,
                workerEnd: {
                  attemptRef: record.attemptRef,
                  admissionGeneration: record.admissionGeneration,
                  turnRunId,
                  outcome: recorded,
                },
              });
            if (record && !wake)
              await options.recordCutOff?.(
                scope,
                current,
                { ...record, state: 'ended', outcome: recorded },
                ends,
              );
            return [
              ...inputs,
              ...incompleteRunEndMutations(
                ends,
                settled.state,
                {
                  chatId,
                  messageId,
                  turnRunId,
                  outcome: recorded,
                  incomplete,
                  wake: wake === true,
                },
                at,
              ),
              ...(wake
                ? daemonChatWakeTimerEndMutations(
                    settled.state,
                    chatId,
                    turnRunId,
                    at,
                    effective,
                  )
                : daemonTurnTimerEndMutations(
                    settled.state.tabsFile.tabs.find(({ id }) => id === chatId)
                      ?.messages ?? [],
                    chatId,
                    turnRunId,
                    at,
                  )),
              ...(effective === 'completed' &&
              record?.claim?.turnRunId === turnRunId &&
              !emptiedTurn(runtime, messageId, effective)
                ? replacedMarkMutations(settled.state, record)
                : []),
            ];
          },
          { source: 'provider', chatIds: [chatId] },
        );
      };
      const key = chatKey(scope, chatId);
      lastRunWrite.set(key, lastWrite);
      if (peerSessionId && askMain)
        askByChat.set(key, {
          turnRunId,
          messageId,
          ask: askMain,
          late: (caps) => {
            if (ended || phase !== 'accepted' || !identity) return;
            const admitted = identity;
            enter();
            chain = chain
              .then(() => writeSteering(admitted, caps))
              .catch(reportSteering)
              .finally(leave);
          },
          asks: 0,
        });
      const forgetSteering = (): void => {
        if (steeringByChat.get(key)?.turnRunId === turnRunId)
          steeringByChat.delete(key);
        if (askByChat.get(key)?.turnRunId === turnRunId) askByChat.delete(key);
        if (codexThreads.get(key) === notedSession) codexThreads.delete(key);
      };
      const reportSteering = (error: unknown): void => {
        if (!(error instanceof SteeringEnded))
          report(error, 'chat-turn-frames:steering');
      };
      const writeSteering = async (
        admitted: ChatIngestIdentity,
        answered?: ChatSteeringCapabilities,
      ): Promise<void> => {
        if (abandoned || chatIngestStorageMoved(storage, admitted)) return;
        await repository().transactWith(
          admitted.scope,
          (current) => {
            const runtime = current.runtimeByChatId[chatId];
            const held = steeringByChat.get(key);
            const caps =
              answered ??
              (held?.turnRunId === turnRunId ? held.caps : undefined);
            if (
              abandoned ||
              ended ||
              !caps ||
              options.ownership.state?.({ ...scope, chatId })?.current?.id !==
                turnRunId ||
              runtime?.activeTurn?.userMessageId !== messageId ||
              !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status) ||
              JSON.stringify(runtime.steeringCapabilities) ===
                JSON.stringify(caps) ||
              chatIngestStorageMoved(storage, admitted)
            )
              return [];
            return [
              {
                type: 'runtime.patched',
                chatId,
                runtime: { ...runtime, steeringCapabilities: caps },
              },
            ];
          },
          {
            source: 'provider',
            chatIds: [chatId],
            beforePublish: () => {
              if (abandoned || ended) throw new SteeringEnded();
            },
          },
        );
      };
      const steering = (
        event: Extract<WorkerAgentTurnEvent, { kind: 'steering' }>,
      ): void => {
        if (
          !DAEMON_WORKER_STEER_PUBLISHED ||
          ended ||
          phase === 'refused' ||
          !provider ||
          peerSessionId
        )
          return;
        const { turnRunId: _run, sequence, kind, ...caps } = event;
        void [_run, sequence, kind];
        steeringByChat.set(key, { turnRunId, messageId, caps });
        if (phase !== 'accepted' || !identity) return;
        const admitted = identity;
        enter();
        chain = chain
          .then(() => writeSteering(admitted))
          .catch(reportSteering)
          .finally(leave);
      };
      const queue = (
        frame: ProviderEventFrame,
        admitted: ChatIngestIdentity,
        isTrusted = false,
      ): void => {
        enter();
        chain = chain
          .then(() => ingest(frame, admitted, isTrusted))
          .finally(leave);
      };
      const botChat = { ...scope, chatId };
      const botTurnEnds = isBotProjectId(scope.projectId)
        ? options.botTurnEnds
        : undefined;
      let notedSession: string | undefined;
      const noteSession = (
        event: Extract<WorkerAgentTurnEvent, { kind: 'transcript' }>,
        runProvider: SessionRecordedProvider,
        admitted: ChatIngestIdentity,
      ): void => {
        const id = auditSessionOf(runProvider, event.payload);
        if (id === undefined || id === notedSession) return;
        notedSession = id;
        if (runProvider === 'codex') codexThreads.set(key, id);
        botTurnEnds?.session(botChat, id);
        enter();
        chain = chain
          .then(async () => {
            if (abandoned || chatIngestStorageMoved(storage, admitted)) return;
            await repository().transactWith(
              admitted.scope,
              (_current, _revision, { turnLaunchAttempts }) => {
                turnLaunchAttempts?.recordSession(
                  turnRunId,
                  { provider: runProvider, id },
                  given,
                );
                return [];
              },
              { source: 'provider', chatIds: [chatId] },
            );
          })
          .catch((error: unknown) => {
            if (notedSession === id) notedSession = undefined;
            report(error, 'chat-turn-frames:session');
          })
          .finally(leave);
      };
      const delivery = (
        event: Extract<WorkerAgentTurnEvent, { kind: 'transcript' }>,
        admitted: ChatIngestIdentity,
      ): void => {
        const parsed = DELIVERY_EVENT.safeParse(event.payload);
        if (!parsed.success) return dropRun('host_only');
        const mutationId = `${chatId}:${messageId}:delivery:daemon-${turnRunId}:${event.sequence}`;
        enter();
        chain = chain
          .then(async () => {
            if (abandoned) return dropRun('drain_timeout');
            if (chatIngestStorageMoved(storage, admitted))
              return dropRun('refused');
            const commit = (): ReturnType<typeof commitInputDelivery> =>
              commitInputDelivery(
                {
                  getRepository: options.getRepository,
                  now,
                  ...(wake && { afterTurn: true as const }),
                },
                { messageId },
                {
                  scope: admitted.scope,
                  chatId,
                  turnRunId,
                  mutationId,
                  event: parsed.data,
                  _meta: { idempotencyKey: mutationId },
                },
              );
            const result = await commit().catch((error: unknown) => {
              report(error, 'chat-turn-frames:delivery');
              return commit();
            });
            if (result.observed || parsed.data.phase !== 'picked-up')
              written += 1;
            else dropRun('not_applied');
          })
          .catch((error: unknown) => {
            dropRun('ingest_failed');
            report(error, 'chat-turn-frames:delivery');
          })
          .finally(leave);
      };
      const saver = claude
        ? createClaudeSessionSaver({ ...claude, chatId, turnRunId })
        : seededSession && createSeededSessionSaver(seededSession);
      const saveSession = async (
        admitted: ChatIngestIdentity,
      ): Promise<void> => {
        if (!saver || abandoned || chatIngestStorageMoved(storage, admitted))
          return;
        await saver.save((build) =>
          repository().transactWith(
            admitted.scope,
            (current, _revision, tx) =>
              abandoned ||
              options.ownership.state?.({ ...scope, chatId })?.current?.id !==
                turnRunId ||
              chatIngestStorageMoved(storage, admitted)
                ? []
                : build(current, tx.turnLaunchAttempts),
            { source: 'provider', chatIds: [chatId] },
          ),
        );
      };
      const reportSession = (error: unknown): void =>
        report(error, 'chat-turn-frames:session');
      const enqueue = (event: WorkerAgentTurnEvent): void => {
        if (event.kind !== 'transcript') return;
        if (!provider || peerSessionId) return dropRun('provider_unserved');
        if (!identity) return dropRun('identity_unresolved');
        if (
          isRecord(event.payload) &&
          event.payload.type === 'canopy_input_delivery'
        )
          return delivery(event, identity);
        if (hostOnlyFrame(provider, event.payload)) return dropRun('host_only');
        if (overflowed || inFlight >= IN_FLIGHT_LIMIT) {
          overflowed = true;
          return dropRun('pending_overflow');
        }
        if (recordsSession(provider)) noteSession(event, provider, identity);
        if (saver?.names(event)) {
          const admitted = identity;
          enter();
          chain = chain
            .then(() => saveSession(admitted))
            .catch(reportSession)
            .finally(leave);
        }
        const payload = chatEventData(provider, event.payload);
        noteTurnEnd(payload);
        const data = event.terminal ? endOfRun(payload, turnRunId) : payload;
        const frame: ProviderEventFrame = {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
          data,
          providerType: storedProvider ?? provider,
          mutationId: `${chatId}:${messageId}:provider:daemon-${turnRunId}:${event.sequence}`,
          source: 'provider',
          ...(wake ? {} : { turnUserMessageId: messageId }),
          ...(!wake &&
            isBotProjectId(scope.projectId) && {
              botTurnOpeningMessageId: messageId,
            }),
        };
        const ends =
          event.terminal && !wake && !isHelperResult(data)
            ? botTurnEnds
            : undefined;
        if (!ends || !isRecord(data)) return queue(frame, identity);
        const admitted = identity;
        enter();
        chain = chain
          .then(async () => {
            const stamps = await ends.stamps(botChat, messageId);
            await ingest(
              { ...frame, data: { ...data, ...stamps } },
              admitted,
              false,
            );
          })
          .finally(leave);
      };
      return {
        ...(identity && { storageDirectory: identity.scope.storageDirectory }),
        sessionUnsaved: () => saver?.unsaved(),
        storageCurrent: () =>
          !!identity && !chatIngestStorageMoved(storage, identity),
        ordered,
        ingest: async (frame) => {
          const admitted = identity;
          if (!peerSessionId || !admitted || phase !== 'accepted' || ended) {
            dropRun(ended ? 'run_ended' : 'not_accepted');
            return { outcome: 'refused', reason: 'turn_not_held' };
          }
          noteTurnEnd(frame.data);
          return ordered(async () => {
            if (saver?.namesData(frame.data))
              await saveSession(admitted).catch(reportSession);
            try {
              const result = await engine.ingest(frame, {
                origin: 'peer',
                identity: admitted,
                peer: {
                  peerKey: peerSessionId,
                  turnRunId,
                  idempotencyKey: frame.mutationId,
                },
              });
              if (result.outcome === 'refused')
                dropRun(
                  result.reason === 'frame_kind_not_served' &&
                    result.kind === 'host_only'
                    ? 'host_only'
                    : 'refused',
                  1,
                  result.reason !== 'frame_kind_not_served' ||
                    (result.kind !== 'host_only' &&
                      result.kind !== 'visual_unadmitted'),
                );
              else if (result.outcome === 'not-applied')
                dropRun('not_applied', 1, rejected.delete(frame.mutationId));
              else written += 1;
              return result;
            } catch (error) {
              dropRun('ingest_failed');
              report(error, 'chat-turn-frames:ingest');
              throw error;
            }
          });
        },
        frame: (event) => {
          if (event.kind === 'steering') {
            if (event.turnRunId === turnRunId) steering(event);
            return;
          }
          if (event.kind !== 'transcript') return;
          if (event.turnRunId !== turnRunId) return dropRun('run_mismatch');
          if (ended) return dropRun('run_ended');
          if (phase === 'refused') return dropRun('not_accepted');
          if (phase === 'accepted') return enqueue(event);
          if (overflowed || pending.length >= PENDING_LIMIT) {
            overflowed = true;
            return dropRun('pending_overflow');
          }
          pending.push(event);
        },
        accept: () => {
          if (phase !== 'pending') return;
          phase = 'accepted';
          if (provider && !peerSessionId)
            try {
              identity = admitChatIngestIdentity(storage, scope, chatId);
            } catch (error) {
              report(error, 'chat-turn-frames:identity');
            }
          if (identity && !peerSessionId && !wake)
            queue(
              {
                projectId: scope.projectId,
                worktreeId: scope.worktreeId,
                chatId,
                data: {
                  type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
                  canopy_turn_user_message_id: messageId,
                  canopy_claims_chat_start: false,
                },
                mutationId: `${chatId}:${messageId}:accepted`,
                turnUserMessageId: messageId,
                ...(queued && { relocateQueuedPrompt: true }),
              },
              identity,
              true,
            );
          if (queued) {
            promptMoved = chain;
            chain = chain.then(() => undefined);
          }
          for (const event of pending.splice(0)) enqueue(event);
        },
        authFailure: async (failure) => {
          if (peerSessionId || !provider) return dropRun('provider_unserved');
          if (ended) return dropRun('run_ended');
          if (phase !== 'accepted') return dropRun('not_accepted');
          if (!identity) return dropRun('identity_unresolved');
          queue(
            {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
              data: failure,
              providerType: storedProvider ?? provider,
              mutationId: `${chatId}:${messageId}:auth-failure:daemon-${turnRunId}:${failure.toolUseId ?? ''}:${failure.failure.dependencyId}`,
              source: 'provider',
              ...(wake ? {} : { turnUserMessageId: messageId }),
            },
            identity,
          );
          await chain;
        },
        turnDiff: async (diff) => {
          if (peerSessionId) return dropRun('provider_unserved');
          if (phase !== 'accepted') return dropRun('not_accepted');
          if (!identity) return dropRun('identity_unresolved');
          if (diffTaken) return dropRun('run_ended');
          diffTaken = true;
          queue(
            {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
              data: {
                type: 'turn_diff',
                userMessageId: messageId,
                files: diff.files,
                totalInsertions: diff.totalInsertions,
                totalDeletions: diff.totalDeletions,
                capturedAt: diff.capturedAt,
                treeRefs: diff.treeRefs,
              },
              mutationId: `${chatId}:${messageId}:turn-diff:daemon-${turnRunId}`,
              turnUserMessageId: messageId,
            },
            identity,
            true,
          );
          await chain;
          summarize();
        },
        refuse: () => {
          if (phase !== 'pending') return;
          forgetSteering();
          phase = 'refused';
          dropRun('not_accepted', pending.splice(0).length);
        },
        drain: (outcome, endStoredByCaller = false) => {
          if (phase === 'pending') {
            phase = 'refused';
            dropRun('not_accepted', pending.splice(0).length);
          }
          ended = true;
          forgetSteering();
          const admitted = identity;
          if (phase === 'accepted' && admitted && outcome) {
            chain = chain
              .then(() => saveSession(admitted))
              .catch(reportSession);
            if (!endStoredByCaller)
              chain = chain
                .then(() => finishRuntime(admitted, outcome))
                .catch((error: unknown) => {
                  report(error, 'chat-turn-frames:runtime-end');
                  return finishRuntime(admitted, outcome);
                })
                .catch((error: unknown) =>
                  report(error, 'chat-turn-frames:runtime-end'),
                );
          } else if (inFlight === 0) {
            summarize();
            return undefined;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const expired = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              abandoned = true;
              if (admitted) {
                resets += 1;
                engine.reset(admitted);
              }
              report(
                new Error('The run end timed out writing its frames.'),
                'chat-turn-frames:drain-timeout',
              );
              resolve();
            }, drainTimeoutMs);
            timer.unref?.();
          });
          return Promise.race([chain, expired]).finally(() => {
            clearTimeout(timer);
            if (lastRunWrite.get(key) === lastWrite) lastRunWrite.delete(key);
            summarize();
          });
        },
        promptMoved: () => promptMoved,
        incomplete: () => lostRows || (abandoned && inFlight > 0),
        creditRefused: () => creditRefused,
      };
    },
    childFrame: (
      { scope, chatId, messageId, turnRunId, storedProvider },
      payload,
    ) => {
      const data = chatEventData('codex', payload);
      if (!isRecord(data)) return;
      let identity: ChatIngestIdentity;
      try {
        identity = admitChatIngestIdentity(storage, scope, chatId);
      } catch (error) {
        drop('identity_unresolved');
        return report(error, 'chat-turn-frames:identity');
      }
      outsideRun.add(data);
      const write = Promise.resolve(
        lastRunWrite.get(chatKey(scope, chatId))?.(),
      )
        .then(() =>
          engine.ingest(
            {
              ...scope,
              chatId,
              data,
              providerType: storedProvider ?? 'codex',
              mutationId: `${chatId}:${messageId}:provider:daemon-${turnRunId}:child-${randomUUID()}`,
              source: 'provider',
              turnUserMessageId: messageId,
            },
            { origin: 'host', identity },
          ),
        )
        .then(({ outcome }) => {
          if (outcome === 'refused') drop('refused');
          else if (outcome === 'not-applied') drop('not_applied');
          else written += 1;
        })
        .catch((error: unknown) => {
          drop('ingest_failed');
          report(error, 'chat-turn-frames:ingest');
        });
      const last = (): Promise<void> => write;
      unsaved.add(last);
      void write.finally(() => unsaved.delete(last));
    },
    counts: () => ({ written, trusted, dropped: { ...dropped } }),
    saved: async (limit) => {
      const expired = limit.then(
        () => true,
        () => true,
      );
      while (unsaved.size > 0) {
        const writes = Promise.all(Array.from(unsaved, (last) => last()));
        if (await Promise.race([writes.then(() => false), expired]))
          return false;
      }
      return true;
    },
  };
}

export function applyOrgMemoryDisclosure(
  tab: Parameters<typeof applyTrustedEventMetadata>[0],
  messageId: string,
  organizationExternalId: string,
  searchId: string | undefined,
  facts: MemorySearchFact[],
  now: number,
): ReturnType<typeof applyTrustedEventMetadata> {
  return applyTrustedEventMetadata(
    tab,
    {
      type: 'org_memory_used',
      localChatId: tab.id,
      localMessageId: messageId,
      organizationExternalId,
      searchId,
      facts,
      canopy_claims_chat_start: false,
    },
    now,
  );
}
