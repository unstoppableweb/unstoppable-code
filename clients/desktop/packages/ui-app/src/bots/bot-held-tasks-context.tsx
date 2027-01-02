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

export interface BotHeldTaskTarget {
  readonly projectId: string;
  readonly taskId: string;
}

export interface BotHeldTaskState {
  readonly botId: string;
  readonly workAtOnce: number;
  readonly firstMessage?: string;
}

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

export function useBotHeldRow(projectId: string, taskId: string): boolean {
  return useBotHeldTask({ projectId, taskId }) !== null;
}

export function useBotHeldTasksRefresh(): (() => void) | null {
  return useContext(HeldTasksContext)?.refresh ?? null;
}
