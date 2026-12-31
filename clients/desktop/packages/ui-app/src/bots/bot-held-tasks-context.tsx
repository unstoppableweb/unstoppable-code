'use client';

import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { BotHeldTasksSnapshot } from '@canopy/app-core';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import {
  UNAVAILABLE_BOT_HELD_TASKS,
  createBotHeldTasksStore,
  type BotHeldTasksStore,
} from '@canopy/app-state/bots';
import { useOptionalCanopyClient } from '@canopy/app-state';

const HeldTasksContext = createContext<BotHeldTasksStore | null>(null);

/**
 * Mount once per window, inside the `CanopyClientProvider`: one read of the
 * Bot tasks waiting for a free slot for every chat line and row status
 * (CAN-10290). A host without held tasks (the web, for now) mounts no store,
 * and nothing shows.
 */
export function BotHeldTasksProvider({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const bots = useOptionalCanopyClient()?.bots;
  const store = useMemo(
    () => (bots?.heldTasks ? createBotHeldTasksStore(bots) : null),
    [bots],
  );
  return (
    <HeldTasksContext.Provider value={store}>
      {children}
    </HeldTasksContext.Provider>
  );
}

const noopSubscribe = (): (() => void) => () => undefined;
const unavailable = (): BotHeldTasksSnapshot => UNAVAILABLE_BOT_HELD_TASKS;

/** A task as the sidebar and chat name it: its project and worktree or entry id. */
export interface BotHeldTaskTarget {
  readonly projectId: string;
  readonly taskId: string;
}

/** A waiting task's Bot and that Bot's Work at once now. */
export interface BotHeldTaskState {
  readonly botId: string;
  readonly workAtOnce: number;
  /** The held first message, shown greyed as queued (CAN-10389). */
  readonly firstMessage?: string;
}

/**
 * The held state of one task, or `null`: nothing to show. It is `null` while
 * Bots is off, on a host without held tasks, while the read is pending or
 * has failed (nothing rather than something wrong), for a task the host does
 * not list, and for a Bot the directory can't name as live. With
 * `creatorBotId`, the task must also be that Bot's.
 */
export function useBotHeldTask(
  target: BotHeldTaskTarget | null,
  creatorBotId?: string,
): BotHeldTaskState | null {
  const store = useContext(HeldTasksContext);
  const directory = useBotIdentityDirectory();
  const reading = store !== null && directory !== null && target !== null;
  const snapshot = useSyncExternalStore(
    reading ? store.subscribe : noopSubscribe,
    reading ? store.getSnapshot : unavailable,
    reading ? store.getSnapshot : unavailable,
  );
  if (!reading || snapshot.status !== 'ready') return null;
  const task = snapshot.tasks.find(
    (held) =>
      held.projectId === target.projectId &&
      held.taskId === target.taskId &&
      (creatorBotId === undefined || held.botId === creatorBotId),
  );
  if (task === undefined || directory.get(task.botId)?.live !== true)
    return null;
  return {
    botId: task.botId,
    workAtOnce: task.workAtOnce,
    ...(task.firstMessage === undefined
      ? {}
      : { firstMessage: task.firstMessage }),
  };
}

const NO_HELD_KEYS: ReadonlySet<string> = new Set();

/**
 * The tasks held now, as `projectId/taskId` keys, for a host that labels
 * many at once (chat tab titles, CAN-10389). Empty whenever
 * {@link useBotHeldTask} would show nothing, by the same rules.
 */
export function useBotHeldTaskKeys(): ReadonlySet<string> {
  const store = useContext(HeldTasksContext);
  const directory = useBotIdentityDirectory();
  const reading = store !== null && directory !== null;
  const snapshot = useSyncExternalStore(
    reading ? store.subscribe : noopSubscribe,
    reading ? store.getSnapshot : unavailable,
    reading ? store.getSnapshot : unavailable,
  );
  return useMemo(() => {
    if (directory === null || snapshot.status !== 'ready') return NO_HELD_KEYS;
    const keys = new Set<string>();
    for (const task of snapshot.tasks)
      if (directory.get(task.botId)?.live === true)
        keys.add(`${task.projectId}/${task.taskId}`);
    return keys.size === 0 ? NO_HELD_KEYS : keys;
  }, [directory, snapshot]);
}

/**
 * Whether a sidebar row's task is held for a free slot (CAN-10389): the row
 * then draws the hourglass in its spinner's place. Read from the held list
 * alone, which names the task's Bot, so it shows as soon as main holds the
 * task, before the row's own creator record is known.
 */
export function useBotHeldRow(projectId: string, taskId: string): boolean {
  return useBotHeldTask({ projectId, taskId }) !== null;
}

/**
 * Reads the held tasks again, for a host that sees a held task's chat start
 * (a person's message, or a send landing): that changes no held row, so no
 * notice comes for it. `null` where the host has no held tasks.
 */
export function useBotHeldTasksRefresh(): (() => void) | null {
  return useContext(HeldTasksContext)?.refresh ?? null;
}
