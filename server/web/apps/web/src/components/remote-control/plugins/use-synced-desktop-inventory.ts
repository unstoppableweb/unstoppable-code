'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  DesktopInventoryKind,
  DesktopInventoryRelayMatch,
} from '@canopy/protocol/desktop-inventory';
import {
  fetchSyncedDesktopInventory,
  projectSyncedDesktopInventory,
  type SyncedDesktopInventory,
} from '@/lib/desktop-inventory/synced-inventory-client';
import {
  takeFirstScreen,
  useFirstScreen,
} from '@/components/first-screen/first-screen';
import { DESKTOP_INVENTORY_PATH } from '@/lib/first-screen/first-screen-paths';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';

function inventoryOf(read: FirstScreenRead): SyncedDesktopInventory | null {
  return read.status >= 200 && read.status < 300
    ? projectSyncedDesktopInventory(read.body)
    : null;
}

export const SYNCED_INVENTORY_POLL_INTERVAL_MS = 30_000;

export type SyncedInventoryPhase =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; inventory: SyncedDesktopInventory; degraded: boolean };

export interface SyncedInventoryRefreshOptions {
  liveRefreshFailed?: boolean;
}

export interface SyncedDesktopInventoryValue {
  phase: SyncedInventoryPhase;
  relayMatch: CurrentInventoryRelayMatch | null;
  refreshing: boolean;
  refresh: (options?: SyncedInventoryRefreshOptions) => void;
}

export interface CurrentInventoryRelayMatch extends DesktopInventoryRelayMatch {
  generation: string;
}

export interface SyncedDesktopInventoryOptions {
  enabled?: boolean;
  kinds?: readonly DesktopInventoryKind[];
  relayDeviceId?: string | null;
  relayGeneration?: string;
}

interface StoredPhase {
  scope: string | null;
  phase: SyncedInventoryPhase;
  proofScope?: { generation: string };
}

const DISABLED_PHASE: SyncedInventoryPhase = { kind: 'error' };
const LOADING_PHASE: SyncedInventoryPhase = { kind: 'loading' };
const NO_REFRESH = (): void => {};

export function useSyncedDesktopInventory({
  enabled = true,
  kinds,
  relayDeviceId,
  relayGeneration,
}: SyncedDesktopInventoryOptions = {}): SyncedDesktopInventoryValue {
  const scope = relayDeviceId ?? null;
  const unfilteredFirstScreen = useFirstScreen();
  const firstScreen =
    kinds === undefined && scope === null ? unfilteredFirstScreen : null;
  const [firstScreenRead] = useState(() =>
    enabled ? firstScreen?.peek(DESKTOP_INVENTORY_PATH) : undefined,
  );
  const firstScreenRequest = useRef(firstScreenRead !== undefined);
  const pendingFirstScreen = useRef(
    enabled && firstScreenRead === undefined ? firstScreen : null,
  );
  const [stored, setStored] = useState<StoredPhase>(() => {
    if (!enabled) return { scope, phase: { kind: 'error' } };
    if (firstScreenRead === undefined) return { scope, phase: LOADING_PHASE };
    const inventory = inventoryOf(firstScreenRead);
    return {
      scope,
      phase: inventory
        ? { kind: 'ready', inventory, degraded: false }
        : { kind: 'error' },
    };
  });
  const [refreshing, setRefreshing] = useState(
    enabled && firstScreenRead === undefined,
  );
  const [liveRefreshFailed, setLiveRefreshFailed] = useState(false);
  const [pollTick, setPollTick] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const proofScope = useMemo(
    () =>
      enabled && scope !== null && relayGeneration !== undefined
        ? { generation: relayGeneration, refreshTick }
        : undefined,
    [enabled, scope, relayGeneration, refreshTick],
  );
  const committedProofScope = useRef<typeof proofScope>(undefined);
  useLayoutEffect(() => {
    committedProofScope.current = proofScope;
    return () => {
      committedProofScope.current = undefined;
    };
  }, [proofScope]);
  const generation = useRef(0);

  const refresh = useCallback(
    (options: SyncedInventoryRefreshOptions = {}): void => {
      if (options.liveRefreshFailed !== undefined) {
        setLiveRefreshFailed(options.liveRefreshFailed);
      }
      setRefreshTick((value) => value + 1);
    },
    [],
  );

  useEffect(() => {
    generation.current += 1;
    if (!enabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStored({ scope, phase: LOADING_PHASE });
      setRefreshing(true);
      setLiveRefreshFailed(false);
      return undefined;
    }
    const controller = new AbortController();
    let timer: number | null = null;
    const ticket = generation.current;
    const poll = (): void => setPollTick((value) => value + 1);
    const clearTimer = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const scheduleNext = (): void => {
      if (document.visibilityState === 'hidden') return;
      timer = window.setTimeout(poll, SYNCED_INVENTORY_POLL_INTERVAL_MS);
    };
    const handleVisibilityChange = (): void => {
      clearTimer();
      if (document.visibilityState !== 'hidden') poll();
    };
    const stop = (): void => {
      controller.abort();
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const answeredByFirstScreen = firstScreenRequest.current;
    firstScreenRequest.current = false;
    if (answeredByFirstScreen && scope === null) {
      scheduleNext();
      return stop;
    }
    setRefreshing(true);
    const pendingScope = scope === null ? pendingFirstScreen.current : null;
    pendingFirstScreen.current = null;
    void takeFirstScreen(pendingScope, DESKTOP_INVENTORY_PATH)
      .then((served) =>
        served === undefined
          ? fetchSyncedDesktopInventory({
              signal: controller.signal,
              ...(kinds !== undefined ? { kinds } : {}),
              ...(scope !== null ? { relayDeviceId: scope } : {}),
            })
          : inventoryOf(served),
      )
      .then((inventory) => {
        if (
          controller.signal.aborted ||
          ticket !== generation.current ||
          proofScope !== committedProofScope.current
        )
          return;
        setRefreshing(false);
        setStored((previous) => {
          if (inventory) {
            return {
              scope,
              phase: { kind: 'ready', inventory, degraded: false },
              proofScope,
            };
          }
          return previous.scope === scope && previous.phase.kind === 'ready'
            ? { scope, phase: { ...previous.phase, degraded: true } }
            : { scope, phase: { kind: 'error' } };
        });
        scheduleNext();
      });
    return stop;
  }, [enabled, kinds, scope, proofScope, pollTick, refreshTick]);

  if (!enabled) {
    return {
      phase: DISABLED_PHASE,
      relayMatch: null,
      refreshing: false,
      refresh: NO_REFRESH,
    };
  }
  const current = stored.scope === scope;
  const phase = current ? stored.phase : LOADING_PHASE;
  const match = phase.kind === 'ready' ? phase.inventory.relayMatch : undefined;
  return {
    phase:
      phase.kind === 'ready' && liveRefreshFailed && !phase.degraded
        ? { ...phase, degraded: true }
        : phase,
    relayMatch:
      !liveRefreshFailed &&
      match &&
      proofScope &&
      stored.proofScope === proofScope
        ? { ...match, generation: proofScope.generation }
        : null,
    refreshing: refreshing || !current,
    refresh,
  };
}

function phaseOfRead(
  read: FirstScreenRead | undefined,
): SyncedInventoryPhase | undefined {
  if (read === undefined) return undefined;
  const inventory = inventoryOf(read);
  return inventory
    ? { kind: 'ready', inventory, degraded: false }
    : { kind: 'error' };
}

export function useSyncedDesktopInventoryInRegion(
  synced: SyncedDesktopInventoryValue,
): SyncedDesktopInventoryValue {
  const firstScreen = useFirstScreen();
  const [served] = useState(() =>
    synced.phase.kind === 'loading'
      ? phaseOfRead(firstScreen?.peek(DESKTOP_INVENTORY_PATH))
      : undefined,
  );
  return synced.phase.kind === 'loading' && served !== undefined
    ? { ...synced, phase: served, relayMatch: null, refreshing: false }
    : synced;
}
