import {
  CORE_SESSION_SNAPSHOT_INSTRUCTIONS,
  CORE_SESSION_SNAPSHOT_QUERIES,
  type SessionSnapshotParams,
  type SessionSnapshotResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../kernel/runtime-profile-graph';
import { isValidId } from './identifiers';

function pairKey(workspace: string, tree: string): string {
  return JSON.stringify([workspace, tree]);
}

// Row offsets refer only to this request's presentation details in main.
// The daemon selects and joins the rows. It never keeps chat data between reads.
function compose(
  input: SessionSnapshotParams,
  revision: number,
): SessionSnapshotResult {
  const { args, chats } = input;
  const overview = !args.workspaceLocalId && !args.worktreeLocalId;
  const workspaces = input.workspaces.flatMap((item, row) => {
    if (item.placeholderProjectId && !overview) return [];
    if (args.workspaceLocalId && item.localId !== args.workspaceLocalId)
      return [];
    return [{ ...item, row }];
  });
  const parents = new Map(
    workspaces
      .filter((item) => !item.placeholderProjectId)
      .map((item) => [item.localId, item]),
  );
  const activity = new Map(
    chats.activity.map(({ workspaceLocalId, worktreeLocalId, ...facts }) => [
      pairKey(workspaceLocalId, worktreeLocalId),
      facts,
    ]),
  );
  const visible = new Set<string>();
  const worktrees = input.worktrees.flatMap((item, row) => {
    const parent = parents.get(item.workspaceLocalId);
    if (
      !parent ||
      parent.type === 'cowork' ||
      (args.worktreeLocalId && item.localId !== args.worktreeLocalId)
    )
      return [];
    const key = pairKey(parent.localId, item.localId);
    if (
      !parent.hidden &&
      !item.hidden &&
      isValidId(parent.localId) &&
      isValidId(item.localId)
    )
      visible.add(key);
    return [{ ...item, row, ...activity.get(key) }];
  });
  const chatSummaries =
    args.includeChatSummaries !== true
      ? []
      : chats.summaries.flatMap(({ target, summaries }, batch) => {
          if (
            !visible.has(
              pairKey(target.workspaceLocalId, target.worktreeLocalId),
            )
          )
            return [];
          return summaries.flatMap((chat, row) =>
            chat.scope === 'worktree' &&
            isValidId(chat.chatId) &&
            chat.workspaceLocalId === target.workspaceLocalId &&
            chat.worktreeLocalId === target.worktreeLocalId
              ? [{ ...chat, batch, row }]
              : [],
          );
        });
  const standaloneChats = chats.standalone.flatMap((chat, row) => {
    if (
      args.standaloneChatLocalId !== undefined
        ? chat.localId !== args.standaloneChatLocalId
        : !!args.workspaceLocalId
    )
      return [];
    if (args.includeChatSummaries === true) {
      const parent = parents.get(chat.projectLocalId);
      if (
        !overview ||
        parent?.type !== 'cowork' ||
        parent.hidden ||
        chat.archived ||
        !isValidId(chat.localId) ||
        (chat.workEntryId !== undefined && !isValidId(chat.workEntryId))
      )
        return [];
    }
    return [{ ...chat, row }];
  });
  return {
    revision,
    compactChats: args.compactChats === true,
    workspaces,
    worktrees,
    chatSummaries,
    standaloneChats,
    ...(overview && {
      w5Recovery: input.w5Recovery,
      backgroundService: input.backgroundService,
    }),
    ...(args.workspaceLocalId && { catalog: input.catalog }),
    appAdvisorItemGroups: input.appAdvisorItemGroups,
  };
}

export function createSessionSnapshotModule(): RuntimeModule {
  let revision = 0;
  return defineRuntimeModule({
    name: 'core.sidebar.session',
    plane: 'core',
    definitions: {
      queries: CORE_SESSION_SNAPSHOT_QUERIES,
      instructions: CORE_SESSION_SNAPSHOT_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.sidebar.session.snapshot': (input) => compose(input, revision),
      },
      // One main peer fans the event out to all local and paired windows. Return
      // it on that peer's request so a reconnect cannot lose a subscription.
      instructions: {
        'core.sidebar.session.invalidate': () => ({
          type: 'stale' as const,
          revision: ++revision,
        }),
      },
      streams: {},
    },
  });
}
