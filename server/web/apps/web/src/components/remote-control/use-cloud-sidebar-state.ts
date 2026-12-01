'use client';

/**
 * Cloud half of the shared app sidebar (`SidebarDataProvider`).
 *
 * `/chat` owns the real cloud session: `useCloudWorkspaces` fans out per-chat
 * transcripts, opens SSE streams, holds chat leases on an interval, and runs a
 * 1s gap-repair tick. None of that may be mounted a second time from another
 * route — the two mounts would contend for the same leases.
 *
 * The sidebar does not need any of it. `buildCloudShellState` is pure, and the
 * `workspaces`/`worktrees` arrays it produces come entirely from the workspaces
 * response; `messagesByChat` only refines `chatMessages` and the activity
 * timestamps. So `{}` yields a complete, correct row projection from two cheap
 * cached reads.
 *
 * Polling goes through the shared `createVisibilityAwarePoll`: the next tick is scheduled only once the current
 * request SETTLES (never on a wall-clock interval), so a hung endpoint holds
 * one pending request instead of stacking one per tick and responses can never
 * resolve out of order, and the chain pauses entirely while the tab is hidden.
 * Failures retain the last known rows and flip `degraded`.
 */
import { useEffect, useRef, useState } from 'react';
import { useFirstScreen } from '@/components/first-screen/first-screen';
import {
  firstScreenBody,
  type FirstScreenRead,
} from '@/lib/first-screen/first-screen-payload';
import {
  toModelCatalog,
  type ProjectableCloudModelOption,
} from '@canopy/protocol/models';
import { buildCloudShellState } from '@/lib/cloud-client/cloud-snapshot';
import { withReadableWorktrees } from '@/lib/cloud-client/cloud-worktree-summaries';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
// Type-only import (erased at build): the service module is server-only and
// must never enter the client bundle.
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { createVisibilityAwarePoll } from './visibility-aware-poll';
import type { SidebarLegMode } from './sidebar/sidebar-store';

const CLOUD_SIDEBAR_REFRESH_INTERVAL_MS = 5_000;
const CLOUD_WORKSPACES_PATH = '/cloud/workspaces';

function isWorkspaceListing(
  value: unknown,
): value is { workspaces: readonly CloudWorkspaceSummary[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'workspaces' in value &&
    Array.isArray(value.workspaces)
  );
}

/**
 * The rail's cloud rows from the server-rendered first screen's workspace
 * read, or `null` without one. The model catalog only refines chat details the
 * rail does not show, so the rows are complete without it; the first poll
 * brings it.
 */
export function cloudSidebarStateFromFirstScreen(
  read: FirstScreenRead | undefined,
): RemoteControlSessionShellState | null {
  const body = firstScreenBody(read);
  return isWorkspaceListing(body)
    ? buildCloudShellState(body.workspaces, toModelCatalog([], null), {})
    : null;
}

export interface CloudSidebarValue {
  /** Last successfully projected cloud state; `null` before the first one. */
  state: RemoteControlSessionShellState | null;
  /**
   * True when the most recent fetch failed. Last-known rows are kept (the next
   * tick retries), so the sidebar degrades instead of blanking.
   */
  degraded: boolean;
}

/** `path` is backend-relative — see `lib/backend-api/base.ts`. */
async function fetchCloudJson<T>(
  path: string,
  signal: AbortSignal,
  priority: RequestPriority | undefined,
): Promise<T> {
  const response = await fetchBackendUrl(path, {
    cache: 'no-store',
    signal,
    ...(priority === undefined ? {} : { priority }),
  });
  if (!response.ok) {
    throw new Error(`${path} failed with ${response.status}`);
  }
  const data: T = await response.json();
  return data;
}

async function fetchCloudSidebarState(
  signal: AbortSignal,
  priority: RequestPriority | undefined,
): Promise<RemoteControlSessionShellState> {
  // `allSettled`, not `all`: `all` rejects the moment the first leg fails and
  // leaves the sibling request in flight, so the next tick could start while a
  // request from this one was still running — exactly the stacking the
  // settle-chained cadence exists to prevent. Waiting for both to settle keeps
  // "at most one poll's worth of requests outstanding" true.
  const [workspacesResult, modelsResult] = await Promise.allSettled([
    fetchCloudJson<{ workspaces: readonly CloudWorkspaceSummary[] }>(
      CLOUD_WORKSPACES_PATH,
      signal,
      priority,
    ),
    fetchCloudJson<{
      models: readonly ProjectableCloudModelOption[];
      defaultModelId?: string | null;
    }>('/cloud/models', signal, priority),
  ]);
  if (workspacesResult.status === 'rejected') {
    throw workspacesResult.reason instanceof Error
      ? workspacesResult.reason
      : new Error('/cloud/workspaces failed');
  }
  if (modelsResult.status === 'rejected') {
    throw modelsResult.reason instanceof Error
      ? modelsResult.reason
      : new Error('/cloud/models failed');
  }
  const { workspaces } = workspacesResult.value;
  const models = modelsResult.value;
  return buildCloudShellState(
    // The listing reaches the projection typed only, so its worktree rows are
    // read at this fetch boundary, as the chat hook reads its own copy of it.
    workspaces.map(withReadableWorktrees),
    toModelCatalog(models.models, models.defaultModelId ?? null),
    // Deliberately empty: see the module comment. Fetching every chat's
    // transcript to order sidebar rows would cost one request per chat.
    {},
  );
}

/**
 * Poll the cloud workspace/model reads and project them into shell state.
 *
 * A mode other than `off` is the caller's cloud entitlement: `canopy-cloud-agents`
 * (resolved server-side by `isCloudAgentsEnabledForBrowserUser`) for a
 * principal with a session, anonymous sessions included: a guest reads their
 * own task chats through the same two routes. NOT the retired Portal flag —
 * reading it as that flag is the mistake that produced the bug fixed in
 * `1e14ac8597`. `/api/cloud/*` 404s when `canopy-cloud-agents` is off and
 * rejects a visitor with no session, so the hook must issue no request at all
 * in either case.
 *
 * `refreshKey` asks for a read now instead of at the next tick: a change of
 * key while `active` restarts the request chain at once and keeps the rows
 * already shown. The superseded chain is aborted and stopped first, so its
 * response cannot land over newer state and only one timer ever exists. The
 * same key, an absent key, `standby`, and `off` change nothing.
 */
export function useCloudSidebarState(
  mode: SidebarLegMode,
  options: {
    readonly refreshKey?: string | null;
    /**
     * Cloud rows a releasing `/chat` handed back (`SidebarStore.getReleaseSeed`).
     * A new seed is fresher than anything this hook fetched before `/chat`
     * claimed the rail, so it is adopted at once and shown until the next
     * response replaces it.
     */
    readonly seed?: RemoteControlSessionShellState | null;
  } = {},
): CloudSidebarValue {
  const seed = options.seed ?? null;
  // Only an active leg has a chain to restart; holding the key constant
  // otherwise keeps `off` and `standby` from rerunning the effect at all.
  const refreshKey = mode === 'active' ? (options.refreshKey ?? null) : null;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = (): void => setRevision((current) => current + 1);
    window.addEventListener('cloud:retained-changed', refresh);
    return () => window.removeEventListener('cloud:retained-changed', refresh);
  }, []);
  const firstScreen = useFirstScreen();
  // The server painted the rail from these rows; hydrating from them keeps the
  // server HTML and the first poll answers in place of a mount-time fetch.
  const [value, setValue] = useState<CloudSidebarValue>(() => ({
    state:
      seed ??
      (mode === 'off'
        ? null
        : cloudSidebarStateFromFirstScreen(
            firstScreen?.peek(CLOUD_WORKSPACES_PATH),
          )),
    degraded: false,
  }));
  // Only a request made at mount may be answered by the first screen. A hook
  // that mounts standing by (`/chat` owns the rail) first requests when that
  // owner releases it, with fresher rows than the page loaded with.
  const firstScreenRequest = useRef(mode === 'active' ? firstScreen : null);
  // Adjust during render (not in an effect) so the seeded rows land in the
  // same commit as the release instead of one painted skeleton later.
  const [adoptedSeed, setAdoptedSeed] = useState(seed);
  if (seed !== adoptedSeed) {
    setAdoptedSeed(seed);
    if (seed !== null && mode !== 'off') {
      setValue({ state: seed, degraded: false });
    }
  }

  // Whether the rail already shows rows: refreshing them is background work,
  // which reads at low priority behind the page's own reads (CAN-3751).
  // Declared before the poll so a commit updates it before the poll runs.
  const showsRowsRef = useRef(value.state !== null);
  useEffect(() => {
    showsRowsRef.current = value.state !== null;
  }, [value.state]);

  useEffect(() => {
    if (mode === 'off') {
      // Drop anything a previous enabled run left behind so a sign-out cannot
      // keep painting the former account's rows.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setValue((previous) =>
        previous.state === null && !previous.degraded
          ? previous
          : { state: null, degraded: false },
      );
      return undefined;
    }
    // A live `/chat` claim owns the painted value. Stop the baseline request
    // chain but retain its last successful projection so releasing the claim
    // can fall back synchronously instead of blanking the rail.
    if (mode === 'standby') return undefined;
    const controller = new AbortController();
    // Request-generation ticket: only the latest issued request may commit
    // state. The poll helper is settle-chained and holds an in-flight guard,
    // so at most one request exists per effect run and this can never fire
    // today; it is belt and braces against any future path that issues a
    // second refresh (a manual retry button, say). The abort check beside it
    // is the one that does real work, on effect rerun and unmount.
    let generation = 0;
    // Last committed projection, serialized. Every poll builds a BRAND-NEW
    // state object, so committing unconditionally would invalidate the
    // consumer's `snapshot` memo on identity every tick and re-render the
    // whole `SidebarSurface` every 5s on every protected route, for rows that
    // almost never change. Comparing the projection is far cheaper than that
    // render. `null` until the first commit, so the first one always lands.
    let lastSerialized: string | null = null;
    // External sync (cached cloud reads); the setState is its whole point.
    const refresh = (): Promise<void> => {
      generation += 1;
      const ticket = generation;
      const scope = firstScreenRequest.current;
      firstScreenRequest.current = null;
      // The server answered the mount-time read: the rows painted from it are
      // current, so the chain starts from them and the next tick reads both.
      // The model catalog only refines chat details the rail does not show.
      const answered = cloudSidebarStateFromFirstScreen(
        scope?.take(CLOUD_WORKSPACES_PATH),
      );
      if (answered !== null) {
        lastSerialized = JSON.stringify(answered);
        return Promise.resolve();
      }
      return fetchCloudSidebarState(
        controller.signal,
        showsRowsRef.current ? 'low' : undefined,
      ).then(
        (state) => {
          if (controller.signal.aborted || ticket !== generation) return;
          const serialized = JSON.stringify(state);
          if (serialized === lastSerialized) {
            // Identical rows. Still clear a stale `degraded` flag — that is
            // state the last tick set, not something this response repeats.
            setValue((previous) =>
              previous.degraded
                ? { state: previous.state, degraded: false }
                : previous,
            );
            return;
          }
          lastSerialized = serialized;
          setValue({ state, degraded: false });
        },
        () => {
          if (controller.signal.aborted || ticket !== generation) return;
          setValue((previous) => ({ state: previous.state, degraded: true }));
        },
      );
    };
    const poll = createVisibilityAwarePoll(
      refresh,
      CLOUD_SIDEBAR_REFRESH_INTERVAL_MS,
    );
    // Rows already on screen (a releasing `/chat` handed them over) are
    // refreshed once the browser is idle: the page that just mounted issues
    // its own reads first, instead of queueing behind this refresh for the
    // same connections (CAN-3751).
    let cancelStart: (() => void) | null = null;
    const { requestIdleCallback: requestIdle, cancelIdleCallback: cancelIdle } =
      window;
    if (
      showsRowsRef.current &&
      typeof requestIdle === 'function' &&
      typeof cancelIdle === 'function'
    ) {
      const handle = requestIdle(() => poll.start(), { timeout: 1000 });
      cancelStart = () => cancelIdle(handle);
    } else {
      poll.start();
    }
    return () => {
      cancelStart?.();
      controller.abort();
      poll.stop();
    };
  }, [mode, revision, refreshKey]);

  return value;
}
