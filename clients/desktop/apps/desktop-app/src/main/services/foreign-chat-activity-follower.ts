import type { ChatStateChange } from '@canopy/desktop-shared/types';
import type {
  DaemonChatCatchUp,
  DaemonChatCommit,
  DaemonChatCommitStep,
  DaemonChatScope,
} from '../canopy-runtime/daemon-chat-commits';
import {
  readCommittedChatMetadata,
  readCommittedChatScope,
  type CommittedChatMetadata,
  type CommittedChatScope,
} from '../lib/committed-chat-scope';
import {
  foreignActivityAccount,
  foreignChatOperationsOfScope,
  publishForeignChatActivity,
  type ForeignChatActivityRuntime,
  type ForeignChatActivityTab,
} from './foreign-activity-sources';

interface ChatFacts {
  unread: boolean;
  transcriptRevision?: number;
  runtime?: ForeignChatActivityRuntime;
}

interface FollowedScope {
  chats: Map<string, ChatFacts>;
  seeded: boolean;
  caughtUpTo?: number;
  work: Promise<void>;
}

export interface ForeignChatActivityFollowerOptions {
  readonly readScope?: (scope: {
    projectId: string;
    worktreeId: string;
  }) => Promise<CommittedChatScope | null>;
  readonly readMetadata?: (scope: {
    projectId: string;
    worktreeId: string;
  }) => Promise<CommittedChatMetadata | null>;
}

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function runtimeFacts({
  status,
  activeTurn,
  queuedMessageIds,
}: ForeignChatActivityRuntime): ForeignChatActivityRuntime {
  return {
    status,
    queuedMessageIds,
    ...(activeTurn === undefined ? {} : { activeTurn }),
  };
}

function committedFacts(
  state: CommittedChatScope | null,
): Map<string, ChatFacts> {
  const chats = new Map<string, ChatFacts>();
  for (const tab of state?.tabsFile.tabs ?? []) {
    const runtime = state?.runtimeByChatId[tab.id];
    chats.set(tab.id, {
      unread: tab.unread === true,
      ...(tab.transcript === undefined
        ? {}
        : { transcriptRevision: tab.transcript.transcriptRevision }),
      ...(runtime === undefined ? {} : { runtime: runtimeFacts(runtime) }),
    });
  }
  return chats;
}

function sameRuntime(
  left: ForeignChatActivityRuntime | undefined,
  right: ForeignChatActivityRuntime | undefined,
): boolean {
  return (
    left?.status === right?.status &&
    left?.activeTurn?.userMessageId === right?.activeTurn?.userMessageId &&
    left?.queuedMessageIds.join() === right?.queuedMessageIds.join()
  );
}

function saysNothingNew(
  known: ReadonlyMap<string, ChatFacts>,
  metadata: CommittedChatMetadata,
): boolean {
  const committed = committedFacts(metadata);
  return (
    committed.size === known.size &&
    Array.from(committed).every(([chatId, next]) => {
      const facts = known.get(chatId);
      return (
        facts !== undefined &&
        facts.unread === next.unread &&
        sameRuntime(facts.runtime, next.runtime) &&
        (metadata.transcriptsBehind.has(chatId)
          ? facts.transcriptRevision !== undefined
          : facts.transcriptRevision === next.transcriptRevision)
      );
    })
  );
}

function applyChange(
  chats: Map<string, ChatFacts>,
  change: ChatStateChange,
): { changed?: string; removed?: string } {
  const facts = (chatId: string): ChatFacts => {
    const known = chats.get(chatId) ?? { unread: false };
    chats.set(chatId, known);
    return known;
  };
  switch (change.type) {
    case 'tab.upserted':
      facts(change.tab.id).unread = change.tab.unread === true;
      return { changed: change.tab.id };
    case 'tab.metadata_patched':
      if ('unread' in change.patch)
        facts(change.tabId).unread = change.patch.unread === true;
      return { changed: change.tabId };
    case 'transcript.updated':
      facts(change.chatId).transcriptRevision =
        change.transcript.transcriptRevision;
      return { changed: change.chatId };
    case 'runtime.patched':
      facts(change.chatId).runtime = runtimeFacts(change.runtime);
      return { changed: change.chatId };
    case 'tab.removed':
      chats.delete(change.tabId);
      return { removed: change.tabId };
    default:
      return {};
  }
}

export function createForeignChatActivityFollower(
  options: ForeignChatActivityFollowerOptions = {},
): DaemonChatCommitStep {
  const readScope = options.readScope ?? readCommittedChatScope;
  const readMetadata =
    options.readMetadata ??
    (options.readScope ? undefined : readCommittedChatMetadata);
  const scopes = new Map<string, FollowedScope>();

  const followed = ({
    workspaceId,
    worktreeId,
  }: DaemonChatScope): FollowedScope => {
    const key = JSON.stringify([workspaceId, worktreeId]);
    let scope = scopes.get(key);
    if (!scope) {
      scope = { chats: new Map(), seeded: false, work: Promise.resolve() };
      scopes.set(key, scope);
    }
    return scope;
  };

  const enqueue = (
    scope: FollowedScope,
    work: () => Promise<void>,
  ): Promise<void> => {
    const run = scope.work.then(work);
    scope.work = run.catch(() => undefined);
    return run;
  };

  const publish = (
    { workspaceId, worktreeId }: DaemonChatScope,
    chatIds: readonly string[],
    chats: ReadonlyMap<string, ChatFacts>,
    removedTabIds: readonly string[] = [],
  ): void => {
    const tabs: ForeignChatActivityTab[] = [];
    const runtimeByChatId: Record<string, ForeignChatActivityRuntime> = {};
    for (const chatId of chatIds) {
      const facts = chats.get(chatId);
      if (!facts?.runtime) continue;
      runtimeByChatId[chatId] = facts.runtime;
      tabs.push({
        id: chatId,
        unread: facts.unread,
        ...(facts.transcriptRevision === undefined
          ? {}
          : { transcript: { transcriptRevision: facts.transcriptRevision } }),
      });
    }
    publishForeignChatActivity({
      projectId: workspaceId,
      worktreeId,
      tabs,
      runtimeByChatId,
      removedTabIds,
    });
  };

  const onCommit = (commit: DaemonChatCommit): Promise<void> => {
    const { generation } = foreignActivityAccount();
    const scope = followed(commit);
    return enqueue(scope, async () => {
      if (commit.event.baseRevision === 0) scope.caughtUpTo = undefined;
      if (commit.event.revision <= (scope.caughtUpTo ?? 0)) return;
      let failure: { readonly error: unknown } | undefined;
      if (!scope.seeded) {
        try {
          scope.chats = committedFacts(
            await readScope({
              projectId: commit.workspaceId,
              worktreeId: commit.worktreeId,
            }),
          );
          scope.seeded = true;
        } catch (error) {
          failure = { error };
        }
      }
      const changed = new Set<string>();
      const removed = new Set<string>();
      for (const change of commit.event.changes) {
        const touched = applyChange(scope.chats, change);
        if (touched.changed !== undefined) changed.add(touched.changed);
        if (touched.removed !== undefined) {
          changed.delete(touched.removed);
          removed.add(touched.removed);
        }
      }
      if (generation === foreignActivityAccount().generation)
        publish(commit, Array.from(changed), scope.chats, Array.from(removed));
      if (failure) throw failure.error;
    });
  };

  const onCatchUp = (scopeId: DaemonChatCatchUp): Promise<void> => {
    const { generation, since } = foreignActivityAccount();
    const { workspaceId, worktreeId, reason } = scopeId;
    const tracksScope = (): boolean =>
      foreignChatOperationsOfScope(workspaceId, worktreeId).length > 0;
    const scope = followed(scopeId);
    if (reason === 'started' && !scope.seeded && !tracksScope())
      return Promise.resolve();
    return enqueue(scope, async () => {
      if (reason === 'missed' && scope.seeded && readMetadata) {
        const metadata = await readMetadata({
          projectId: workspaceId,
          worktreeId,
        });
        if (metadata && saysNothingNew(scope.chats, metadata)) return;
      }
      const state = await readScope({ projectId: workspaceId, worktreeId });
      const chats = committedFacts(state);
      scope.chats = chats;
      scope.seeded = true;
      scope.caughtUpTo = state?.revision;
      if (generation !== foreignActivityAccount().generation) return;
      const operations = foreignChatOperationsOfScope(workspaceId, worktreeId);
      const gone = operations.flatMap(({ chatId }) =>
        chatId === undefined || chats.has(chatId) ? [] : [chatId],
      );
      publish(scopeId, [], chats, gone);
      for (const tab of state?.tabsFile.tabs ?? []) {
        const facts = chats.get(tab.id);
        const runtime = state?.runtimeByChatId[tab.id];
        if (!facts?.runtime || !runtime) continue;
        const known = operations.filter(({ chatId }) => chatId === tab.id);
        const last = known[known.length - 1];
        if (
          last === undefined &&
          (reason === 'started' || (runtime.lastActivityAt ?? 0) < since)
        )
          continue;
        const turnId =
          runtime.activeTurn?.userMessageId ??
          last?.operationId ??
          tab.lastAcceptedUserMessageId;
        const publishAs = (as: ForeignChatActivityRuntime): void =>
          publish(
            scopeId,
            [tab.id],
            new Map([[tab.id, { ...facts, runtime: as }]]),
          );
        if (
          last?.active === true &&
          last.operationId !== turnId &&
          !runtime.queuedMessageIds.includes(last.operationId)
        )
          publishAs({
            status: 'completed',
            queuedMessageIds: runtime.queuedMessageIds,
          });
        if (
          turnId !== undefined &&
          runtime.status !== 'idle' &&
          !RUNNING_STATUSES.has(runtime.status) &&
          !known.some(({ operationId }) => operationId === turnId)
        )
          publishAs({
            status: 'streaming',
            queuedMessageIds: runtime.queuedMessageIds,
            activeTurn: {
              userMessageId: turnId,
              startedAt: runtime.lastActivityAt ?? 0,
            },
          });
        publishAs(facts.runtime);
      }
    });
  };

  return { name: 'other account activity', onCommit, onCatchUp };
}
