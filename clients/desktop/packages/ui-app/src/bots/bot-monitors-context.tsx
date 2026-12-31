'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  BotMonitorStopOutcome,
  BotMonitoredTask,
  BotMonitorsSnapshot,
} from '@canopy/app-core';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import {
  UNAVAILABLE_BOT_MONITORS,
  createBotMonitorsStore,
  sameBotMonitorTarget,
  type BotMonitorTarget,
  type BotMonitorsStore,
} from '@canopy/app-state/bots';
import { useOptionalCanopyClient } from '@canopy/app-state';

const MonitorsContext = createContext<BotMonitorsStore | null>(null);

export function BotMonitorsProvider({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const bots = useOptionalCanopyClient()?.bots;
  const store = useMemo(
    () => (bots?.monitors ? createBotMonitorsStore(bots) : null),
    [bots],
  );
  return (
    <MonitorsContext.Provider value={store}>
      {children}
    </MonitorsContext.Provider>
  );
}

const noopSubscribe = (): (() => void) => () => undefined;
const unavailable = (): BotMonitorsSnapshot => UNAVAILABLE_BOT_MONITORS;

export function useBotMonitoring(target: BotMonitorTarget | null): {
  readonly monitoring: boolean | 'failed' | null;
  readonly store: BotMonitorsStore | null;
} {
  const store = useContext(MonitorsContext);
  const reading = store !== null && target !== null;
  const snapshot = useSyncExternalStore(
    reading ? store.subscribe : noopSubscribe,
    reading ? store.getSnapshot : unavailable,
    reading ? store.getSnapshot : unavailable,
  );
  const listed =
    target !== null &&
    snapshot.status === 'ready' &&
    snapshot.monitors.some((monitor) => sameBotMonitorTarget(monitor, target));
  const key =
    target === null
      ? null
      : `${target.botId}\0${target.projectId}\0${target.taskId}`;
  const ready = snapshot.status === 'ready';
  useEffect(() => {
    if (key !== null && ready && !listed) store?.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);
  return {
    monitoring:
      target === null || snapshot.status === 'unavailable'
        ? null
        : snapshot.status === 'failed'
          ? 'failed'
          : listed,
    store,
  };
}

export interface BotMonitorScope {
  readonly botId?: string;
  readonly projectId?: string;
}

export type BotMonitorListing =
  | { readonly status: 'off' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly monitors: readonly BotMonitor[] };

const LISTING_OFF: BotMonitorListing = Object.freeze({ status: 'off' });
const LISTING_FAILED: BotMonitorListing = Object.freeze({ status: 'failed' });

export function useBotMonitorListing(scope: BotMonitorScope | null): {
  readonly listing: BotMonitorListing;
  readonly stop:
    | ((target: BotMonitorTarget) => Promise<BotMonitorStopOutcome>)
    | null;
  readonly openTask: ((task: BotMonitoredTask) => void) | null;
} {
  const store = useContext(MonitorsContext);
  const directory = useBotIdentityDirectory();
  const bots = useOptionalCanopyClient()?.bots;
  const botId = scope?.botId;
  const projectId = scope?.projectId;
  const reading =
    store !== null &&
    directory !== null &&
    scope !== null &&
    (botId === undefined || directory.get(botId)?.live === true);
  const snapshot = useSyncExternalStore(
    reading ? store.subscribe : noopSubscribe,
    reading ? store.getSnapshot : unavailable,
    reading ? store.getSnapshot : unavailable,
  );
  const listing = useMemo((): BotMonitorListing => {
    if (!reading || snapshot.status === 'unavailable') return LISTING_OFF;
    if (snapshot.status === 'failed') return LISTING_FAILED;
    return {
      status: 'ready',
      monitors: snapshot.monitors.filter(
        (monitor) =>
          (botId === undefined || monitor.botId === botId) &&
          (projectId === undefined || monitor.projectId === projectId) &&
          directory?.get(monitor.botId)?.live === true,
      ),
    };
  }, [reading, snapshot, botId, projectId, directory]);
  const openMonitoredTask = bots?.openMonitoredTask?.bind(bots);
  const openTask = useMemo(
    () =>
      openMonitoredTask
        ? (task: BotMonitoredTask): void => openMonitoredTask(task)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bots],
  );
  return {
    listing,
    stop: reading ? store.stop : null,
    openTask,
  };
}

export function useStopBotMonitor(
  stop: ((target: BotMonitorTarget) => Promise<BotMonitorStopOutcome>) | null,
  target: BotMonitorTarget,
): {
  readonly onStop: (() => void) | null;
  readonly pending: boolean;
  readonly failed: boolean;
} {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (stop === null) return { onStop: null, pending, failed };
  const onStop = (): void => {
    if (pending) return;
    setPending(true);
    setFailed(false);
    void stop(target).then(
      (outcome) => {
        setPending(false);
        setFailed(!outcome.ok);
      },
      () => {
        setPending(false);
        setFailed(true);
      },
    );
  };
  return { onStop, pending, failed };
}
