import { randomUUID } from 'node:crypto';
import type {
  ChatTurnOutcome,
  ChatTurnRecord,
  PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
import type {
  ChatCoreMutation,
  ChatRuntimeState,
  ChatTabMetadataPatch,
  PersistedChatMessage,
} from '@canopy/agent-transcript/chat-state/types';
import type { ChatTurnOwnershipSnapshot } from '../../queue/chat-turn-ownership';
import type {
  ChatTurnStateHandoff,
  ChatTurnStateHandoffOptions,
  ChatTurnStateHandoffSnapshot,
  ChatTurnStateScope,
  ChatTurnStopStage,
} from '../../queue/chat-turn-state-handoff';
import type { VisualToolIdentityResolver } from '../../storage/chat-visual-contracts';
import { withTurnEnd, withoutTurnEnd } from '../lib/chat-turn-ends';
import { sameChatStateValue } from '../lib/same-chat-state-value';
import type { ChatScopeKey, ChatStateCommit } from './chat-state-contracts';
import type { CanonicalChatState } from './chat-state-reducer';
import type { ChatStateV2Repository } from './chat-state-v2-repository';
import {
  applyTurnEffects,
  projectTurnRuntime,
  snapshotTimerRows,
} from './chat-turn-effects';
import {
  emptyCompletionTurn,
  isFreshArchivedStart,
} from './provider-event-helpers';

type ChatStateRepositoryPort = Pick<
  ChatStateV2Repository,
  'transactWith' | 'transactProviderEventWith'
>;

function tabAutoRoutedModels(
  current: CanonicalChatState,
  chatId: string,
): Readonly<Record<string, string>> | undefined {
  return current.tabsFile.tabs.find((tab) => tab.id === chatId)
    ?.autoRoutedModels;
}

function withTurnSnapshot(
  mutations: ChatCoreMutation[],
  current: Pick<CanonicalChatState, 'runtimeByChatId'>,
  chatId: string,
  snapshot: ChatTurnStateHandoffSnapshot,
  project: (runtime: ChatRuntimeState) => ChatRuntimeState = (runtime) => ({
    ...runtime,
    turn: snapshot.turn,
  }),
): void {
  const index = mutations.findIndex(
    (mutation) =>
      mutation.type === 'runtime.patched' && mutation.chatId === chatId,
  );
  const existing = index >= 0 ? mutations[index] : undefined;
  if (existing?.type === 'runtime.patched') {
    mutations[index] = { ...existing, runtime: project(existing.runtime) };
    return;
  }
  const runtime = current.runtimeByChatId[chatId] ?? {
    status: 'idle' as const,
    queuedMessageIds: [],
  };
  mutations.push({
    type: 'runtime.patched',
    chatId,
    runtime: project(runtime),
  });
}

function recordSnapshotTurnEnds(
  mutations: ChatCoreMutation[],
  current: CanonicalChatState,
  chatId: string,
  snapshot: ChatTurnStateHandoffSnapshot,
  now: number,
): void {
  const tab = current.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  );
  if (!tab) return;
  const records = new Map<string, ChatTurnRecord>();
  for (const record of [
    ...(snapshot.turnRecords ?? []),
    snapshot.turn.lastEnded,
    snapshot.turn.current,
  ])
    if (record) records.set(record.id, record);
  let runtime = current.runtimeByChatId[chatId];
  let recorded = tab.turnEnds;
  for (const mutation of mutations)
    if (mutation.type === 'runtime.patched' && mutation.chatId === chatId)
      runtime = mutation.runtime;
    else if (
      mutation.type === 'tab.metadata_patched' &&
      mutation.tabId === chatId &&
      'turnEnds' in mutation.patch
    )
      recorded = mutation.patch.turnEnds ?? undefined;
  const empty = emptyCompletionTurn(runtime);
  let ends = recorded;
  for (const effect of snapshot.effects ?? []) {
    if (effect.type !== 'turn.ended') continue;
    const record = records.get(effect.turnId);
    if (record?.userMessageId === undefined) continue;
    ends = withTurnEnd(
      ends,
      record.userMessageId,
      effect.outcome === 'completed' && record.userMessageId === empty
        ? 'failed'
        : effect.outcome,
      record.endedAtMs ?? now,
      tab.trackedPlanImplementation?.userMessageId,
    );
  }
  const running = snapshot.turn.current?.userMessageId;
  if (running !== undefined) ends = withoutTurnEnd(ends, running);
  if (ends !== recorded)
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { turnEnds: ends ?? null },
    });
  const inputIds = { ...tab.rootTurnInputIds };
  for (const record of Array.from(records.values()))
    if (record.inputIds !== undefined || record.userMessageId === undefined)
      inputIds[record.id] = [...(record.inputIds ?? [])];
  if (!sameChatStateValue(tab.rootTurnInputIds, inputIds))
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { rootTurnInputIds: inputIds },
    });
}

export function autoArchiveOwnerPatch(
  autoArchive: boolean | null | undefined,
  turn: PersistedChatTurnState | undefined,
): Pick<ChatTabMetadataPatch, 'autoArchiveTurnId'> {
  if (autoArchive === undefined) return {};
  return { autoArchiveTurnId: (autoArchive && turn?.current?.id) || null };
}

function settleAutoArchiveOwner(
  mutations: ChatCoreMutation[],
  current: CanonicalChatState,
  chatId: string,
  snapshot: Pick<ChatTurnStateHandoffSnapshot, 'effects' | 'lifecycle'> & {
    readonly turn: { readonly current?: Pick<ChatTurnRecord, 'id'> };
  },
): void {
  const tab = current.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  );
  let marked = tab?.autoArchive === true;
  let owner = tab?.autoArchiveTurnId;
  for (const mutation of mutations)
    if (mutation.type === 'tab.created' && mutation.tab.id === chatId) {
      marked = mutation.tab.autoArchive === true;
      owner = mutation.tab.autoArchiveTurnId;
    } else if (
      mutation.type === 'tab.metadata_patched' &&
      mutation.tabId === chatId
    ) {
      if ('autoArchive' in mutation.patch)
        marked = mutation.patch.autoArchive === true;
      if ('autoArchiveTurnId' in mutation.patch)
        owner = mutation.patch.autoArchiveTurnId ?? undefined;
    }
  if (!marked) {
    if (owner !== undefined)
      mutations.push({
        type: 'tab.metadata_patched',
        tabId: chatId,
        patch: { autoArchiveTurnId: null },
      });
    return;
  }
  const ended = new Map<string, string>();
  for (const effect of snapshot.effects ?? [])
    if (effect.type === 'turn.ended') ended.set(effect.turnId, effect.outcome);
  const starts: string[] = [];
  for (const entry of snapshot.lifecycle ?? [])
    if (entry.transition === 'start' && !starts.includes(entry.turnId))
      starts.push(entry.turnId);
  const running = snapshot.turn.current?.id;
  const adopted = owner ?? starts[0] ?? running;
  const newerStart =
    adopted !== undefined &&
    starts.slice(starts.indexOf(adopted) + 1).some((id) => id !== adopted);
  const endedUnfinished =
    adopted !== undefined &&
    ended.has(adopted) &&
    ended.get(adopted) !== 'completed';
  if (
    endedUnfinished ||
    newerStart ||
    (running !== undefined && adopted !== running)
  )
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { autoArchive: null, autoArchiveTurnId: null },
    });
  else if (adopted !== owner)
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { autoArchiveTurnId: adopted },
    });
}

export function autoArchiveTurnMutations(
  current: CanonicalChatState,
  chatId: string,
  turn: { readonly id: string; readonly outcome?: ChatTurnOutcome },
): ChatCoreMutation[] {
  const { id, outcome } = turn;
  const mutations: ChatCoreMutation[] = [];
  settleAutoArchiveOwner(mutations, current, chatId, {
    turn: outcome === undefined ? { current: { id } } : {},
    lifecycle: [
      { turnId: id, generation: 0, transition: 'start', inputIds: [] },
    ],
    effects:
      outcome === undefined
        ? []
        : [{ type: 'turn.ended', turnId: id, outcome }],
  });
  return mutations;
}

export interface ChatTurnHandoffCommitHost {
  repository(): ChatStateRepositoryPort;
  turnHandoff(): ChatTurnStateHandoff;
  now(): number;
  turnOwnership(scope: ChatTurnStateScope): ChatTurnOwnershipSnapshot;
  warn(message: string, context?: unknown): void;
}

export interface ChatTurnHandoffCommits {
  commitHandoffSnapshot: ChatTurnStateHandoffOptions['commit'];
  transactWithTurnHandoff(
    scope: ChatScopeKey,
    build: Parameters<ChatStateRepositoryPort['transactWith']>[1],
    options: Parameters<ChatStateRepositoryPort['transactWith']>[2],
    visualAdmission?: { resolveToolKey: VisualToolIdentityResolver },
    requireTurnPlacement?: boolean,
    stagedStop?: () => ChatTurnStopStage | undefined,
    closesPausesAfterCommit?: boolean,
  ): Promise<ChatStateCommit>;
}

export function createChatTurnHandoffCommits(
  host: ChatTurnHandoffCommitHost,
): ChatTurnHandoffCommits {
  const turnHandoffNonce = randomUUID();
  let turnHandoffCommitSequence = 0;

  function attachTurnSnapshot(
    mutations: ChatCoreMutation[],
    current: CanonicalChatState,
    chatId: string,
    snapshot: ChatTurnStateHandoffSnapshot,
    placement: 'defer' | 'skip' = 'defer',
  ): boolean {
    try {
      const skipped = applyTurnEffects(current, mutations, snapshot, {
        skipUnplaceable: placement === 'skip',
      });
      if (skipped.length > 0)
        host.warn(
          '[chat-state] Canonical timers could not be placed:',
          skipped,
        );
    } catch {
      return false;
    }
    const refusal = current.tabsFile.tabs.find(
      ({ id }) => id === chatId,
    )?.aiCreditsNoBillingSource;
    const previousTurn = current.runtimeByChatId[chatId]?.turn;
    if (
      refusal &&
      !mutations.some(
        (mutation) =>
          mutation.type === 'tab.metadata_patched' &&
          mutation.tabId === chatId &&
          mutation.patch.aiCreditsNoBillingSource !== undefined,
      ) &&
      snapshot.turnRecords?.some(
        (turn) =>
          turn.origin === 'user' &&
          turn.userMessageId !== undefined &&
          turn.startedAtMs > refusal.detectedAt &&
          !previousTurn?.endedTurnIds.includes(turn.id) &&
          (previousTurn?.current?.id !== turn.id ||
            previousTurn.current.userMessageId !== turn.userMessageId) &&
          snapshot.lifecycle?.some(
            (owner) =>
              owner.turnId === turn.id &&
              owner.transition !== 'end' &&
              owner.inputIds[0] === turn.userMessageId,
          ),
      )
    )
      mutations.push({
        type: 'tab.metadata_patched',
        tabId: chatId,
        patch: { aiCreditsNoBillingSource: null },
      });
    dropSupersededRefusals(mutations, current, chatId, snapshot);
    recordSnapshotTurnEnds(mutations, current, chatId, snapshot, host.now());
    settleAutoArchiveOwner(mutations, current, chatId, snapshot);
    const ownership = host.turnOwnership(snapshot.scope);
    withTurnSnapshot(mutations, current, chatId, snapshot, (runtime) =>
      projectTurnRuntime(runtime, snapshot.turn, ownership),
    );
    return true;
  }

  function dropSupersededRefusals(
    mutations: ChatCoreMutation[],
    current: CanonicalChatState,
    chatId: string,
    snapshot: ChatTurnStateHandoffSnapshot,
  ): void {
    const refused = current.tabsFile.tabs.find(
      ({ id }) => id === chatId,
    )?.aiCreditsRefusedInputs;
    if (refused === undefined || refused.length === 0) return;
    const started = [
      ...(snapshot.turnRecords ?? []),
      snapshot.turn.current,
      snapshot.turn.lastEnded,
    ];
    const kept = refused.filter(
      (entry) =>
        !started.some(
          (turn) =>
            turn?.userMessageId === entry.userMessageId &&
            turn.startedAtMs > entry.detectedAt,
        ),
    );
    if (kept.length === refused.length) return;
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { aiCreditsRefusedInputs: kept.length > 0 ? kept : null },
    });
  }

  async function commitHandoffSnapshot(
    snapshot: ChatTurnStateHandoffSnapshot,
  ): Promise<{
    applied: boolean;
    written?: ChatTurnStateHandoffSnapshot;
    timerMessages?: readonly PersistedChatMessage[];
    autoRoutedModels?: Readonly<Record<string, string>>;
  }> {
    if (!host.turnHandoff().isCurrent(snapshot)) return { applied: false };
    let written: ChatTurnStateHandoffSnapshot | undefined;
    let timerMessages: PersistedChatMessage[] = [];
    let autoRoutedModels: Readonly<Record<string, string>> | undefined;
    turnHandoffCommitSequence += 1;
    const commit = await host.repository().transactWith(
      {
        projectId: snapshot.scope.projectId,
        worktreeId: snapshot.scope.worktreeId,
      },
      (current) => {
        if (!host.turnHandoff().isCurrent(snapshot)) return [];
        const exists = current.tabsFile.tabs.some(
          (tab) => tab.id === snapshot.scope.chatId,
        );
        if (!exists) {
          const archived = current.archivesFile.archived.find(
            (entry) => entry.tab.id === snapshot.scope.chatId,
          );
          if (!isFreshArchivedStart(archived, snapshot.turn))
            host.turnHandoff().invalidate(snapshot.scope);
          return [];
        }
        written = host.turnHandoff().snapshotNow(snapshot.scope);
        if (!written) return [];
        const mutations: ChatCoreMutation[] = [];
        if (
          attachTurnSnapshot(
            mutations,
            current,
            snapshot.scope.chatId,
            written,
            'skip',
          )
        ) {
          timerMessages = snapshotTimerRows(mutations, written);
          autoRoutedModels = tabAutoRoutedModels(
            current,
            snapshot.scope.chatId,
          );
        } else {
          const ownership = host.turnOwnership(snapshot.scope);
          const turn = written.turn;
          mutations.length = 0;
          withTurnSnapshot(
            mutations,
            current,
            snapshot.scope.chatId,
            written,
            (runtime) => projectTurnRuntime(runtime, turn, ownership),
          );
        }
        return mutations;
      },
      {
        source: 'automation',
        fullTranscript: true,
        mutationId: `turn-state-handoff:${snapshot.scope.chatId}:${turnHandoffNonce}:${turnHandoffCommitSequence}`,
        chatIds: [snapshot.scope.chatId],
      },
    );
    return {
      applied: commit.applied,
      ...(written ? { written } : {}),
      timerMessages,
      ...(autoRoutedModels ? { autoRoutedModels } : {}),
    };
  }

  async function transactWithTurnHandoff(
    scope: ChatScopeKey,
    build: Parameters<ChatStateRepositoryPort['transactWith']>[1],
    options: Parameters<ChatStateRepositoryPort['transactWith']>[2],
    visualAdmission?: { resolveToolKey: VisualToolIdentityResolver },
    requireTurnPlacement = false,
    stagedStop?: () => ChatTurnStopStage | undefined,
    closesPausesAfterCommit = false,
  ): Promise<ChatStateCommit> {
    const snapshots: Array<{
      snapshot: ChatTurnStateHandoffSnapshot;
      timerMessages: PersistedChatMessage[];
      autoRoutedModels: Readonly<Record<string, string>> | undefined;
    }> = [];
    const withTurnState: typeof build = async (
      current,
      revision,
      transaction,
    ) => {
      const mutations = await build(current, revision, transaction);
      for (const mutation of mutations) {
        if (
          mutation.type === 'pending_question.upserted' &&
          mutation.question.answeredAt === undefined &&
          mutation.question.delivery !== 'async'
        ) {
          host.turnHandoff().observePauseFromState(
            {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId: mutation.question.chatId,
            },
            {
              type: 'PauseOpened',
              ownerKind: 'question',
              ownerId: mutation.question.requestId,
              atMs: host.now(),
            },
            current.runtimeByChatId[mutation.question.chatId]?.turn,
          );
        } else if (
          mutation.type === 'pending_question.removed' &&
          !closesPausesAfterCommit
        ) {
          host.turnHandoff().observePauseFromState(
            {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId: mutation.chatId,
            },
            {
              type: 'PauseClosed',
              ownerKind: 'question',
              ownerId: mutation.requestId,
              atMs: host.now(),
            },
            current.runtimeByChatId[mutation.chatId]?.turn,
          );
        }
      }
      const chatIds = new Set(options.chatIds ?? []);
      for (const mutation of mutations) {
        if (mutation.type === 'tab.created') chatIds.add(mutation.tab.id);
        if ('chatId' in mutation) chatIds.add(mutation.chatId);
        if (mutation.type === 'tab.removed') chatIds.add(mutation.tabId);
      }
      const merged = mutations.map((mutation): ChatCoreMutation => {
        if (mutation.type !== 'runtime.patched') return mutation;
        const previousTurn = current.runtimeByChatId[mutation.chatId]?.turn;
        return mutation.runtime.turn === undefined && previousTurn !== undefined
          ? {
              ...mutation,
              runtime: { ...mutation.runtime, turn: previousTurn },
            }
          : mutation;
      });
      for (const chatId of Array.from(chatIds)) {
        if (
          mutations.some(
            (mutation) =>
              (mutation.type === 'tab.removed' && mutation.tabId === chatId) ||
              (mutation.type === 'archive.upserted' &&
                mutation.entry.tab.id === chatId),
          )
        ) {
          continue;
        }
        const target = {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
        };
        host
          .turnHandoff()
          .seedFromState(target, current.runtimeByChatId[chatId]?.turn);
        const stage = stagedStop?.();
        const snapshot =
          stage?.scope.chatId === chatId
            ? host.turnHandoff().stagedSnapshot(stage)
            : host.turnHandoff().snapshotNow(target);
        if (!snapshot || !host.turnHandoff().isCurrent(snapshot)) continue;
        if (!attachTurnSnapshot(merged, current, chatId, snapshot)) {
          if (requireTurnPlacement)
            throw new Error('Canonical turn snapshot could not be committed');
          continue;
        }
        snapshots.push({
          snapshot,
          timerMessages: snapshotTimerRows(merged, snapshot),
          autoRoutedModels: tabAutoRoutedModels(current, chatId),
        });
      }
      return merged;
    };
    const commit = visualAdmission
      ? await host
          .repository()
          .transactProviderEventWith(
            scope,
            withTurnState,
            options,
            visualAdmission,
          )
      : await host.repository().transactWith(scope, withTurnState, options);
    for (const { snapshot, timerMessages, autoRoutedModels } of snapshots) {
      host
        .turnHandoff()
        .acknowledge(snapshot, commit.applied, timerMessages, autoRoutedModels);
    }
    return commit;
  }

  return { commitHandoffSnapshot, transactWithTurnHandoff };
}
