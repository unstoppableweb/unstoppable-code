'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFirstScreen } from '@/components/first-screen/first-screen';
import {
  firstScreenBody,
  type FirstScreenRead,
} from '@/lib/first-screen/first-screen-payload';
import { toModelCatalog } from '@canopy/protocol/models';
import { buildCloudShellState } from '@/lib/cloud-client/cloud-snapshot';
import { withReadableWorktrees } from '@/lib/cloud-client/cloud-worktree-summaries';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { createVisibilityAwarePoll } from './visibility-aware-poll';
import type { SidebarLegMode } from './sidebar/sidebar-store';

const CLOUD_SIDEBAR_REFRESH_INTERVAL_MS = 30_000;
const CLOUD_SIDEBAR_RETRY_INTERVAL_MS = 5_000;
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

export function cloudSidebarStateFromFirstScreen(
  read: FirstScreenRead | undefined,
): RemoteControlSessionShellState | null {
  const body = firstScreenBody(read);
  return isWorkspaceListing(body)
    ? buildCloudShellState(body.workspaces, toModelCatalog([], null), {})
    : null;
}

export interface CloudSidebarValue {
  state: RemoteControlSessionShellState | null;
  degraded: boolean;
}

export interface CloudSidebarLeg extends CloudSidebarValue {
  readonly retry: () => void;
}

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
  const { workspaces } = await fetchCloudJson<{
    workspaces: readonly CloudWorkspaceSummary[];
  }>(CLOUD_WORKSPACES_PATH, signal, priority);
  return buildCloudShellState(
    workspaces.map(withReadableWorktrees),
    toModelCatalog([], null),
    {},
  );
}

export function useCloudSidebarState(
  mode: SidebarLegMode,
  options: {
    readonly refreshKey?: string | null;
    readonly seed?: RemoteControlSessionShellState | null;
  } = {},
): CloudSidebarLeg {
  const seed = options.seed ?? null;
  const refreshKey = mode === 'active' ? (options.refreshKey ?? null) : null;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = (): void => setRevision((current) => current + 1);
    window.addEventListener('cloud:retained-changed', refresh);
    return () => window.removeEventListener('cloud:retained-changed', refresh);
  }, []);
  const firstScreen = useFirstScreen();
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
  const firstScreenRequest = useRef(mode === 'active' ? firstScreen : null);
  const [adoptedSeed, setAdoptedSeed] = useState(seed);
  if (seed !== adoptedSeed) {
    setAdoptedSeed(seed);
    if (seed !== null && mode !== 'off') {
      setValue({ state: seed, degraded: false });
    }
  }

  const showsRowsRef = useRef(value.state !== null);
  useEffect(() => {
    showsRowsRef.current = value.state !== null;
  }, [value.state]);

  useEffect(() => {
    if (mode === 'off') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setValue((previous) =>
        previous.state === null && !previous.degraded
          ? previous
          : { state: null, degraded: false },
      );
      return undefined;
    }
    if (mode === 'standby') return undefined;
    const controller = new AbortController();
    let generation = 0;
    let lastSerialized: string | null = null;
    let nextReadMs = CLOUD_SIDEBAR_REFRESH_INTERVAL_MS;
    const refresh = (): Promise<void> => {
      generation += 1;
      const ticket = generation;
      const scope = firstScreenRequest.current;
      firstScreenRequest.current = null;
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
          nextReadMs = CLOUD_SIDEBAR_REFRESH_INTERVAL_MS;
          const serialized = JSON.stringify(state);
          if (serialized === lastSerialized) {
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
          nextReadMs = CLOUD_SIDEBAR_RETRY_INTERVAL_MS;
          setValue((previous) => ({ state: previous.state, degraded: true }));
        },
      );
    };
    const poll = createVisibilityAwarePoll(refresh, () => nextReadMs);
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

  const retry = useCallback(
    (): void => setRevision((current) => current + 1),
    [],
  );
  return useMemo(() => ({ ...value, retry }), [value, retry]);
}
