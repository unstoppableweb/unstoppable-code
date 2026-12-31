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

/**
 * Mount once per window, inside the `CanopyClientProvider`: one monitor
 * snapshot for every creator mark and listing (BOTS-21). It reads only while
 * something shows monitors.
 */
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

/**
 * Whether the Bot monitors this task: `true`, `false`, `null` when the host
 * does not serve monitors, or `'failed'` when its last read failed. A task
 * the last read did not list asks for one more read when it first shows, so
 * a row a Bot has just created is current.
 */
export function useBotMonitoring(target: BotMonitorTarget | null): {
  readonly monitoring: boolean | 'failed' | null;
  readonly store: BotMonitorsStore | null;
} {
  const store = useContext(MonitorsContext);
  // A row whose Bot the directory cannot name never starts the reads.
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
    // Once per task shown: a later Stop must not read again from here.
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

/** Which monitors a listing shows; both set means both must match. */
export interface BotMonitorScope {
  /** Only this Bot's monitors: a Bot's chat, or a Bot workspace. */
  readonly botId?: string;
  /** Only monitors of this project's tasks. */
  readonly projectId?: string;
}

/**
 * A monitor listing (BOTS-21, CAN-8332). `off`: show nothing (Bots off, no
 * monitors on this host, an archived Bot, or no scope). `failed`: the
 * monitors could not be read, so the listing says so and offers no Stop,
 * never an empty list. `ready`: the live Bots' monitors in scope.
 */
export type BotMonitorListing =
  | { readonly status: 'off' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly monitors: readonly BotMonitor[] };

const LISTING_OFF: BotMonitorListing = Object.freeze({ status: 'off' });
const LISTING_FAILED: BotMonitorListing = Object.freeze({ status: 'failed' });

/**
 * The monitors in `scope`, from the window's one snapshot (the store the
 * creator marks read, so a Stop anywhere leaves every listing). Reads start
 * only while Bots is on (the host gives a Bot directory) and `scope` is set,
 * and never for an archived Bot. Rows of a Bot the directory cannot name or
 * that is archived are left out. `openTask` is present only where this
 * window can show the task.
 */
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
    // The client's method is stable for the client's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bots],
  );
  return {
    listing,
    stop: reading ? store.stop : null,
    openTask,
  };
}

/**
 * One listing row's Stop monitoring: pending while the host answers, and
 * failed when it did not stop (the row stays, with its Stop).
 */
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
