'use client';

/**
 * Synced desktop inventory for the portal Plugins section (CAN-2830).
 *
 * Reads the cloud store instead of the paired desktop: one fetch on mount,
 * then a settle-then-schedule poll so a desktop push shows up without a
 * reload, and an explicit `refresh()` for the page's Refresh affordance.
 * The last successful inventory is kept through a failed poll (`degraded`),
 * so a blip degrades the freshness label instead of blanking the page.
 * `/chat` names the selected computer's relay device (CAN-7441), so its
 * pipelines come from that computer; other callers read the account view.
 */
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
  /**
   * Outcome of asking the paired desktop first: `true` when at least one
   * live command failed (the store re-read may still succeed, but what it
   * shows is not the desktop's current state, so `degraded` stays set),
   * `false` when every command succeeded (clears it). Omitted when no
   * desktop was asked (offline refresh, poll): the last reported outcome is
   * kept, since nothing has been learned about the desktop.
   */
  liveRefreshFailed?: boolean;
}

export interface SyncedDesktopInventoryValue {
  phase: SyncedInventoryPhase;
  /** Only a successful relay-scoped read for the current connection. */
  relayMatch: CurrentInventoryRelayMatch | null;
  /** True while a refresh (initial, poll, or manual) is in flight. */
  refreshing: boolean;
  refresh: (options?: SyncedInventoryRefreshOptions) => void;
}

export interface CurrentInventoryRelayMatch extends DesktopInventoryRelayMatch {
  generation: string;
}

export interface SyncedDesktopInventoryOptions {
  /**
   * `false` for a principal with no synced inventory to read (a browser
   * guest): no fetch, no timer, an inert `refresh()`, and the settled
   * `error` phase a failed first read reports. Defaults to `true`.
   */
  enabled?: boolean;
  /**
   * Read only these kinds (a stable array), so a bounded read cannot drop
   * them behind other kinds' documents. The first screen's read covers every
   * kind, so a filtered read skips it. Defaults to every kind.
   */
  kinds?: readonly DesktopInventoryKind[];
  /**
   * The selected computer's relay device (CAN-7441): read that computer's
   * inventory instead of the most recently synced one. Absent or `null`
   * reads the account-level view. The first screen only holds the
   * account-level read, so a scoped read skips it.
   */
  relayDeviceId?: string | null;
  /** Pass the consumer's live generation when it needs an actionable match. */
  relayGeneration?: string;
}

/** A phase together with the relay device it was read for. */
interface StoredPhase {
  scope: string | null;
  phase: SyncedInventoryPhase;
  proofScope?: { generation: string };
}

const DISABLED_PHASE: SyncedInventoryPhase = { kind: 'error' };
// One constant, so a consumer memoizing on `phase` stays stable while a
// switched device's first read is in flight.
const LOADING_PHASE: SyncedInventoryPhase = { kind: 'loading' };
const NO_REFRESH = (): void => {};

export function useSyncedDesktopInventory({
  enabled = true,
  kinds,
  relayDeviceId,
  relayGeneration,
}: SyncedDesktopInventoryOptions = {}): SyncedDesktopInventoryValue {
  const scope = relayDeviceId ?? null;
  // The inventory as the server read it for the first screen answers the
  // first render and the mount-time read. It is the unfiltered,
  // account-level read, so a filtered or device-scoped read cannot use it.
  const unfilteredFirstScreen = useFirstScreen();
  const firstScreen =
    kinds === undefined && scope === null ? unfilteredFirstScreen : null;
  const [firstScreenRead] = useState(() =>
    enabled ? firstScreen?.peek(DESKTOP_INVENTORY_PATH) : undefined,
  );
  const firstScreenRequest = useRef(firstScreenRead !== undefined);
  // The scope the mount-time read may still be answered from, when the read
  // it needs is on its way.
  const pendingFirstScreen = useRef(
    enabled && firstScreenRead === undefined ? firstScreen : null,
  );
  // The phase is tied to the device it was read for, so a switch never
  // shows the previous computer's inventory as the new one's.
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
  // Identity fences A → B → A and repeated link states, not just a change
  // of relay ID. A manual refresh withdraws the previous proof immediately.
  // A background poll keeps proof for the still-current response until it
  // settles; a failure clears it even when the raw response is retained.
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
    // Bumped first, even when disabled, so a request still in flight from an
    // enabled run can never commit after the gate closes.
    generation.current += 1;
    if (!enabled) {
      // Drop what an enabled run left behind, so re-enabling starts clean.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStored({ scope, phase: LOADING_PHASE });
      setRefreshing(true);
      setLiveRefreshFailed(false);
      return undefined;
    }
    const controller = new AbortController();
    let timer: number | null = null;
    const ticket = generation.current;
    const scheduleNext = (): void => {
      // A poll keeps whatever the last manual refresh reported about the
      // desktop; only a manual refresh can clear a live-refresh failure.
      timer = window.setTimeout(() => {
        setPollTick((value) => value + 1);
      }, SYNCED_INVENTORY_POLL_INTERVAL_MS);
    };
    const answeredByFirstScreen = firstScreenRequest.current;
    firstScreenRequest.current = false;
    if (answeredByFirstScreen && scope === null) {
      // The first screen answered the mount-time read; poll from here.
      scheduleNext();
      return () => {
        controller.abort();
        if (timer !== null) window.clearTimeout(timer);
      };
    }
    // External sync (store fetch); the setState is its whole point.
    setRefreshing(true);
    // The first screen only answers the account-level read.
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
        // A retired verified read must not replace the cached response in
        // the gap before the effect aborts it.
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
          // Keep the last inventory through a failed poll only when it was
          // read for this same device; after a switch, a failure must not
          // revive the previous computer's inventory.
          return previous.scope === scope && previous.phase.kind === 'ready'
            ? { scope, phase: { ...previous.phase, degraded: true } }
            : { scope, phase: { kind: 'error' } };
        });
        scheduleNext();
      });
    return () => {
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [enabled, kinds, scope, proofScope, pollTick, refreshTick]);

  if (!enabled) {
    return {
      phase: DISABLED_PHASE,
      relayMatch: null,
      refreshing: false,
      refresh: NO_REFRESH,
    };
  }
  // Until the switched device's first read lands, report it as loading.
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

/**
 * The synced inventory as a first-screen data region shows it (CAN-3751).
 * The page's hook sits outside its regions and starts loading; until it has
 * taken the first screen's read, the region shows the phase that same read
 * gives, which is where the hook will land. A region renders the same thing
 * on the server, while hydrating, and once the hook catches up.
 */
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
