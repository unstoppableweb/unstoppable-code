import { useMemo } from 'react';
import {
  createCoreCoworkStore,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';
import { CoreChatAgentWorkGetResultSchema } from '@canopy/protocol/canopy-core';
import { watchShownSidebarWorktreeRows } from '@/components/remote-control/sidebar/sidebar-worktree-rows';
import {
  cloudChatLocalId,
  cloudExternalIdOf,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  shownWebCoreCloudChats,
  subscribeWebCoreCloudChatThreads,
} from '@/lib/web-core-client/cloud-chat-threads';

export function boundCloudChatIds(input: {
  readonly summaries: readonly {
    readonly chatId: string;
    readonly worktreeLocalId?: string;
  }[];
  readonly webCore: boolean;
  readonly openChatIds: ReadonlySet<string>;
  readonly v2ChatIds: ReadonlySet<string>;
}): ReadonlySet<string> {
  return new Set(
    input.summaries.flatMap(({ chatId }) =>
      !input.webCore ||
      input.openChatIds.has(chatId) ||
      !input.v2ChatIds.has(chatId)
        ? [chatId]
        : [],
    ),
  );
}

export function listedV2ChatIds(
  workspaces: readonly {
    readonly chats: readonly {
      readonly externalId: string;
      readonly protocolVersion?: 1 | 2;
    }[];
  }[],
): string[] {
  return workspaces.flatMap((workspace) =>
    workspace.chats.flatMap((chat) =>
      chat.protocolVersion === 2 ? [cloudChatLocalId(chat.externalId)] : [],
    ),
  );
}

export function cloudBindingSets(
  input: Parameters<typeof boundCloudChatIds>[0] & {
    readonly discoveringChatIds: ReadonlySet<string>;
  },
): {
  readonly bound: ReadonlySet<string>;
  readonly discoveryOnly: ReadonlySet<string>;
} {
  const { discoveringChatIds, ...rest } = input;
  const bound = boundCloudChatIds({
    ...rest,
    openChatIds: new Set([...rest.openChatIds, ...discoveringChatIds]),
  });
  const boundIfAllV2 = boundCloudChatIds({
    ...rest,
    v2ChatIds: new Set(rest.summaries.map(({ chatId }) => chatId)),
  });
  return {
    bound,
    discoveryOnly: new Set(
      [...bound].filter((chatId) => !boundIfAllV2.has(chatId)),
    ),
  };
}

const isActiveStatus = (status: string): boolean =>
  status === 'streaming' || status === 'pending';

export function activeBindingChatIds(input: {
  readonly optimisticPendingChatIds: readonly string[];
  readonly liveMessages: readonly {
    readonly chatId: string;
    readonly message: { readonly status: string };
  }[];
  readonly deliveringChatIds: ReadonlySet<string>;
}): string[] {
  return [
    ...new Set([
      ...input.optimisticPendingChatIds,
      ...input.liveMessages.flatMap((event) =>
        isActiveStatus(event.message.status) ? [event.chatId] : [],
      ),
      ...input.deliveringChatIds,
    ]),
  ].sort();
}

const ACTIVE = new Set(['running', 'queued', 'awaiting_user']);

export function webCoreActiveTaskChatIds(
  tasksByProject: Readonly<
    Record<
      string,
      readonly { readonly worktreeId: string; readonly state: string }[]
    >
  >,
): string[] {
  return Object.values(tasksByProject).flatMap((tasks) =>
    tasks
      .filter((task) => ACTIVE.has(task.state))
      .map((task) => cloudChatLocalId(task.worktreeId)),
  );
}

export interface WebCoreBackgroundChatsState {
  readonly shownChatIds: ReadonlySet<string>;
  readonly shownWorktreeIds: ReadonlySet<string>;
  readonly activeTaskChatIds: readonly string[];
  readonly tasksByProject: TasksByProject;
  readonly parkedCounts: ReadonlyMap<string, number>;
}

type TasksByProject = Readonly<
  Record<
    string,
    readonly {
      readonly worktreeId: string;
      readonly state: string;
      readonly updatedAt: string;
    }[]
  >
>;

export const NO_BACKGROUND_CHATS: WebCoreBackgroundChatsState = {
  shownChatIds: new Set(),
  shownWorktreeIds: new Set(),
  activeTaskChatIds: [],
  tasksByProject: {},
  parkedCounts: new Map(),
};

export interface ParkedWorkRead {
  readonly chatId: string;
  readonly version: string;
  readonly state: string;
}

export const WORKING_TASK_READ_INTERVAL_MS = 5_000;

export function parkedWorkReads(input: {
  readonly summaries: readonly {
    readonly chatId: string;
    readonly worktreeLocalId?: string;
  }[];
  readonly bound: ReadonlySet<string>;
  readonly tasksByProject: TasksByProject;
  readonly shownWorktreeIds: ReadonlySet<string>;
  readonly openChatIds: ReadonlySet<string>;
}): ParkedWorkRead[] {
  const worktreeOf = new Map(
    input.summaries.map(({ chatId, worktreeLocalId }) => [
      chatId,
      worktreeLocalId,
    ]),
  );
  const shown = new Set(input.shownWorktreeIds);
  for (const chatId of input.openChatIds) {
    const worktree = worktreeOf.get(chatId);
    if (worktree !== undefined) shown.add(worktree);
  }
  return Object.values(input.tasksByProject).flatMap((tasks) =>
    tasks.flatMap((task) => {
      const worktree = worktreeOf.get(cloudChatLocalId(task.worktreeId));
      if (worktree === undefined || !shown.has(worktree)) return [];
      return input.summaries.flatMap(({ chatId, worktreeLocalId }) =>
        worktreeLocalId === worktree && !input.bound.has(chatId)
          ? [{ chatId, version: task.updatedAt, state: task.state }]
          : [],
      );
    }),
  );
}

export function webCoreStreamingChatIds(
  bound: ReadonlySet<string> | null,
  activeTaskChatIds: readonly string[],
  threadRunningChatIds: Iterable<string> = [],
): string[] {
  if (bound === null) return [];
  return [...activeTaskChatIds, ...threadRunningChatIds];
}

export function collapsedGroupWorktreeIds(
  workspaces: readonly {
    readonly itemGroups?: readonly {
      readonly collapsed?: boolean;
      readonly memberIds: readonly string[];
    }[];
  }[],
): string[] {
  return workspaces.flatMap((workspace) =>
    (workspace.itemGroups ?? []).flatMap((group) =>
      group.collapsed === true ? group.memberIds : [],
    ),
  );
}

const sameIds = (
  left: Iterable<string>,
  right: ReadonlySet<string>,
): boolean => {
  const ids = [...left];
  return ids.length === right.size && ids.every((id) => right.has(id));
};

export function useWebCoreBackgroundChats(input: {
  readonly enabled: boolean;
  readonly accountKey: string | undefined;
  readonly authGeneration: string | undefined;
}): ReturnType<typeof createWebCoreBackgroundChats> | null {
  const { enabled, accountKey, authGeneration } = input;
  return useMemo(
    () =>
      enabled && accountKey !== undefined && authGeneration !== undefined
        ? createWebCoreBackgroundChats()
        : null,
    [enabled, accountKey, authGeneration],
  );
}

export function createWebCoreBackgroundChats(
  createStore: typeof createCoreCoworkStore = createCoreCoworkStore,
): {
  getSnapshot(): WebCoreBackgroundChatsState;
  subscribe(listener: () => void): () => void;
  setConnection(
    invoker: CoreCoworkInvoker | null,
    onlineGeneration: number | null,
  ): void;
  readParkedWork(reads: readonly ParkedWorkRead[]): void;
  start(): () => void;
} {
  let generation: number | null = null;
  let invoker: CoreCoworkInvoker | null = null;
  const tasks = createStore({
    reconnect: () => invoker,
    repositoryTasks: true,
  });
  const listeners = new Set<() => void>();
  let shownWorktreeIds: ReadonlySet<string> = new Set();
  let state = NO_BACKGROUND_CHATS;
  const parked = new Map<
    string,
    {
      version: string;
      state: string;
      readAt: number;
      count: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  const ask = (chatId: string, version: string, state: string): void => {
    const current = invoker;
    if (current === null) return;
    const previous = parked.get(chatId);
    clearTimeout(previous?.timer);
    const asked = {
      version,
      state,
      readAt: Date.now(),
      count: previous?.count ?? 0,
    };
    parked.set(chatId, asked);
    void current
      .request('core.chat.agentWork.get', {
        chatId: cloudExternalIdOf(chatId),
      })
      .then((reply) => {
        const read = reply.ok
          ? CoreChatAgentWorkGetResultSchema.safeParse(reply.value)
          : null;
        if (
          !read?.success ||
          parked.get(chatId) !== asked ||
          asked.version !== version
        )
          return;
        asked.count = read.data.backgroundWork?.liveTaskCount ?? 0;
        publishParked();
      })
      .catch(() => {});
  };
  const publishParked = (): void => {
    state = {
      ...state,
      parkedCounts: new Map(
        [...parked].flatMap(([chatId, { count }]) =>
          count > 0 ? [[chatId, count] as const] : [],
        ),
      ),
    };
    for (const listener of [...listeners]) listener();
  };
  const update = (): void => {
    const shown = shownWebCoreCloudChats();
    const active = webCoreActiveTaskChatIds(tasks.getState().tasksByProject);
    const next = {
      shownChatIds: sameIds(shown, state.shownChatIds)
        ? state.shownChatIds
        : shown,
      shownWorktreeIds,
      activeTaskChatIds: sameIds(active, new Set(state.activeTaskChatIds))
        ? state.activeTaskChatIds
        : active,
      tasksByProject: tasks.getState().tasksByProject,
      parkedCounts: state.parkedCounts,
    };
    if (
      next.shownChatIds === state.shownChatIds &&
      next.shownWorktreeIds === state.shownWorktreeIds &&
      next.activeTaskChatIds === state.activeTaskChatIds &&
      next.tasksByProject === state.tasksByProject
    )
      return;
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const showRow = (worktreeLocalId: string): void => {
    if (shownWorktreeIds.has(worktreeLocalId)) return;
    shownWorktreeIds = new Set([...shownWorktreeIds, worktreeLocalId]);
    update();
  };
  const hideRow = (worktreeLocalId: string): void => {
    if (!shownWorktreeIds.has(worktreeLocalId)) return;
    const next = new Set(shownWorktreeIds);
    next.delete(worktreeLocalId);
    shownWorktreeIds = next;
    update();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setConnection(next, onlineGeneration) {
      if (onlineGeneration === generation) return;
      generation = onlineGeneration;
      invoker = onlineGeneration === null ? null : next;
      for (const entry of parked.values()) {
        entry.version = '';
        entry.readAt = -Infinity;
      }
      tasks.getState().disconnect('offline');
      if (next !== null && onlineGeneration !== null)
        void tasks.getState().connect(next);
    },
    readParkedWork(reads) {
      const due = new Set(reads.map(({ chatId }) => chatId));
      let dropped = false;
      for (const [chatId, entry] of [...parked])
        if (!due.has(chatId)) {
          clearTimeout(entry.timer);
          dropped = parked.delete(chatId) || dropped;
        }
      if (dropped) publishParked();
      if (invoker === null) return;
      for (const { chatId, version, state } of reads) {
        const entry = parked.get(chatId);
        if (entry?.version === version && entry.state === state) continue;
        const wait =
          entry !== undefined && entry.state === state && ACTIVE.has(state)
            ? entry.readAt + WORKING_TASK_READ_INTERVAL_MS - Date.now()
            : 0;
        if (entry === undefined || wait <= 0) {
          ask(chatId, version, state);
          continue;
        }
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (parked.get(chatId) === entry) ask(chatId, version, state);
        }, wait);
      }
    },
    start() {
      const stops = [
        tasks.subscribe(update),
        subscribeWebCoreCloudChatThreads(update),
        watchShownSidebarWorktreeRows(showRow, hideRow),
      ];
      update();
      return () => {
        for (const stop of stops) stop();
        for (const entry of parked.values()) clearTimeout(entry.timer);
        generation = null;
        tasks.getState().disconnect('offline');
      };
    },
  };
}
