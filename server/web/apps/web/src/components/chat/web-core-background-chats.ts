// ---------------------------------------------------------------------------
// Background cloud chats with `canopy-web-core-client` on (CAN-6092).
//
// A REST conversation binding not bound from its web core thread (CAN-6509)
// holds an `/events/stream`, so binding every listed chat would hold one per
// chat and starve the web core's lease requests on the shared connection.
// With the flag on, only open chats, chats with a live reply, a send or a
// delivery in flight, and chats not known as v2 keep a binding; a turn Core
// reports running holds none by itself (CAN-6772). A background chat's rail
// state comes from the web core's task list (`core.chat.task.list`, kept live by
// `core.chat.task.events`), which lists cowork tasks and a git project's
// worktree root chats alike (CAN-6106). Its subagent count badge comes from
// Core's background work report (CAN-4050, CAN-6509). Its server side effects
// run without a stream (CAN-6105) and its attention comes from the
// account-wide stream (CAN-6113).
// ---------------------------------------------------------------------------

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

/**
 * The chats that keep a REST conversation binding. Flag off: every chat, as
 * before. Flag on: the open chats (with those that have a send, a turn or a
 * delivery in flight), and a chat not known as conversation v2, which the
 * web core does not serve.
 */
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

/**
 * The chats the cloud listing names conversation v2 (CAN-6744), as local ids.
 * Each summary carries its row's protocol, so these need no discovery read to
 * be known v2; a summary without one (an older server) is still discovered.
 */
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

/**
 * The chats that keep a REST binding, and those among them held only because
 * their protocol is unknown or their own binding is still discovering: they
 * would not be bound if every chat were known v2. A discovery-only binding
 * stops at a v2 answer, with no snapshot fetch (CAN-6092). Open and
 * delivering chats are never discovery-only, and with the flag off none is. `openChatIds` must not hold the discovery marks: a
 * chat's own discovery would make it a full binding and rebuild it mid-way.
 */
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

/**
 * The chats whose binding reports a send, a live reply or a delivery in
 * flight: they keep it until that settles, as unbinding would leave their
 * marks unsettled and cancel their delivery retry. A transcript's projected
 * status is not one: a turn Core reports running projects as streaming for
 * as long as Core says so, and an unbound chat's mark comes from its task
 * row (CAN-6772). Sorted, each once.
 */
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

/** Task states the rail shows as working, as a bound chat's live reply does. */
const ACTIVE = new Set(['running', 'queued', 'awaiting_user']);

/**
 * The local chat ids of the tasks that are working now: cowork tasks and a
 * git project's worktree root chats (CAN-6106).
 */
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
      // A task is its root chat: its id is the chat's external id.
      .map((task) => cloudChatLocalId(task.worktreeId)),
  );
}

export interface WebCoreBackgroundChatsState {
  /** The chats a pane shows (the web core thread pins). */
  readonly shownChatIds: ReadonlySet<string>;
  /** The rail's worktree rows on screen. */
  readonly shownWorktreeIds: ReadonlySet<string>;
  /** The local chat ids of the tasks that are working now. */
  readonly activeTaskChatIds: readonly string[];
  /** The cowork task list, as the shared cowork store holds it. */
  readonly tasksByProject: TasksByProject;
  /** Parked chats' live background tasks, from Core (CAN-4050). */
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
  /** The task's `updatedAt`. */
  readonly version: string;
  readonly state: string;
}

/**
 * A working task's unbound chats read Core's background work at most once
 * per this, and at once when the task's state changes; an idle task's chats
 * read on each change. shortcut: a hidden chat of a working task shows its badge
 * up to this late, not live; move it onto a pushed agent-work change once
 * CAN-4094 has one.
 */
export const WORKING_TASK_READ_INTERVAL_MS = 5_000;

/**
 * The unbound chats of each task, whose background work Core runs during a
 * turn and may still run after it ended (parked, REG-3081), each with its
 * task's version and state: a read is due once per task change, throttled
 * while the task works (`WORKING_TASK_READ_INTERVAL_MS`). Only a task whose
 * rail row is shown, or that holds an open chat (its tab strip and the
 * rail's pinned selected row show the badge), needs one, so an off-screen
 * task is read once it shows: reading every idle task on load drained the
 * web core's pool (CAN-6096).
 */
export function parkedWorkReads(input: {
  readonly summaries: readonly {
    readonly chatId: string;
    readonly worktreeLocalId?: string;
  }[];
  readonly bound: ReadonlySet<string>;
  readonly tasksByProject: TasksByProject;
  /** Worktree rows on screen, and collapsed groups' members. */
  readonly shownWorktreeIds: ReadonlySet<string>;
  /** The chats a pane shows or the route opens. */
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

/**
 * The chats the rail marks as working. `bound` null: the flag is off or the
 * listing is not known, so every bootstrap mark stands.
 */
export function webCoreStreamingChatIds(
  bound: ReadonlySet<string> | null,
  activeTaskChatIds: readonly string[],
  bootstrapActiveChatIds: readonly string[],
  threadRunningChatIds: Iterable<string> = [],
): string[] {
  if (bound === null) return [...bootstrapActiveChatIds];
  return [
    // An unbound chat's bootstrap mark never settles: its task does.
    ...bootstrapActiveChatIds.filter((chatId) => bound.has(chatId)),
    // A task marks its worktree while any of its chats runs, bound or not.
    ...activeTaskChatIds,
    // An open chat's thread says so with no REST stream (CAN-6509).
    ...threadRunningChatIds,
  ];
}

/** A collapsed item group's members: its header shows their activity. */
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

/**
 * Background chats for one account while the flag is on, known from the
 * first render. Keyed like the web core connection, not on it: the
 * connection exists only after an effect, and until background chats exist
 * the bound set is "every chat", so every chat would bind and fetch.
 */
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

/**
 * The flag-on wiring of background chats, outside React so it is testable:
 * the cowork task list on each new connection, the pane-shown chats and the
 * on-screen rail rows. The caller derives the bound set from it in render.
 */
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
  // One request with no response leaves the connection standing, so no new
  // generation reconnects the store: it reconnects itself on this one
  // (CAN-6442).
  // A git worktree's working mark and badge come from its task row too.
  const tasks = createStore({
    reconnect: () => invoker,
    repositoryTasks: true,
  });
  const listeners = new Set<() => void>();
  let shownWorktreeIds: ReadonlySet<string> = new Set();
  let state = NO_BACKGROUND_CHATS;
  /**
   * Per read chat: the task version and state read last, when, its live
   * count, and a throttled read's timer.
   */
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
        // Only the entry that asked, unless a new connection voided it.
        if (
          !read?.success ||
          parked.get(chatId) !== asked ||
          asked.version !== version
        )
          return;
        asked.count = read.data.backgroundWork?.liveTaskCount ?? 0;
        publishParked();
      })
      // A failed read keeps the last count until the task changes.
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
    // Unchanged values keep their identity, so the rail's memos hold.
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
    /** Reads the task list again on each new connection; drops it offline. */
    setConnection(next, onlineGeneration) {
      if (onlineGeneration === generation) return;
      generation = onlineGeneration;
      invoker = onlineGeneration === null ? null : next;
      // A new connection reads every parked chat again.
      for (const entry of parked.values()) {
        entry.version = '';
        entry.readAt = -Infinity;
      }
      tasks.getState().disconnect('offline');
      if (next !== null && onlineGeneration !== null)
        void tasks.getState().connect(next);
    },
    /**
     * Reads Core's background work report of each chat whose task changed,
     * at most once per WORKING_TASK_READ_INTERVAL_MS while the task works
     * and in the same state; the last change in an interval reads once it
     * ends. shortcut: Core counts its live background work, which the
     * badge's background tasks may not match exactly; check once staging
     * runs a parked subagent. shortcut: a parked task that ends without a
     * wake turn sends no task change, so its count holds until the next
     * one; a poll fixes it if staging shows it.
     */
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
        // Throttled: the latest version reads once the interval ends.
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
