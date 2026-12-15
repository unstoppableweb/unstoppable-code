'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type { ModelCatalog } from '@canopy/protocol/models';
import { withoutPersistent } from '@/lib/remote-control/ordinary-model-catalog';
import type { RemoteControlStandaloneChatEntity } from '@/components/remote-control/remote-control-types';
import { REMOTE_CONTROL_STATE_REQUEST_DEBOUNCE_MS } from '@/components/remote-control/use-remote-control-state-request';
import {
  COMPUTER_CHANGE_MAX_WAIT_MS,
  COMPUTER_CHANGE_QUIET_MS,
  createQuietRefresh,
  WORKTREE_READ_TIMEOUT_MS,
  withReadTimeout,
} from '@/lib/remote-control-direct/computer-refresh';

const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000] as const;

function routeKeyOf(row: RemoteControlStandaloneChatEntity): string {
  return JSON.stringify([row.model, row.providerType, row.executionHarness]);
}

/** Only the selected Cowork chat needs a catalog with route-specific proof. */
export function useDirectCoworkCatalog(
  child: CanopyClient | null,
  open: boolean,
  epoch: number,
  selected: RemoteControlStandaloneChatEntity | undefined,
): ModelCatalog | undefined {
  const id = selected?.localId;
  const projectId = selected?.projectLocalId;
  const workEntryId = selected?.workEntryId;
  const routeKey = selected === undefined ? undefined : routeKeyOf(selected);
  // Child identity also fences the browser's account: the owner replaces its
  // client on account or sign-in changes. Epoch fences reconnects to that owner.
  const scope = useMemo(
    () =>
      !open || child === null || id === undefined
        ? null
        : { child, id, projectId, workEntryId, epoch },
    [child, open, id, projectId, workEntryId, epoch],
  );
  const [catalog, setCatalog] = useState<{
    readonly scope: NonNullable<typeof scope>;
    readonly routeKey: string;
    readonly models: ModelCatalog;
    readonly ordinary: ModelCatalog;
    readonly stale: boolean;
  } | null>(null);
  const updateRoute = useRef<((key: string) => void) | null>(null);

  useLayoutEffect(() => {
    if (scope === null) return;
    let cancelled = false;
    let route: string | undefined;
    let generation = 0;
    let inFlight = false;
    let queued = false;
    let initialTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;

    const read = async (requestedRoute: string): Promise<void> => {
      const started = generation;
      try {
        const snapshot = await withReadTimeout(
          scope.child.query('session.snapshot', {
            standaloneChatLocalId: scope.id,
          }),
          WORKTREE_READ_TIMEOUT_MS,
        );
        if (cancelled || started !== generation) return;
        const row = snapshot.standaloneChats.find(
          (row) =>
            row.localId === scope.id &&
            !row.archived &&
            row.projectLocalId === scope.projectId &&
            row.workEntryId === scope.workEntryId &&
            routeKeyOf(row) === requestedRoute,
        );
        if (row === undefined) {
          // The overview and scoped read can briefly disagree about the target.
          scheduleRetry();
          return;
        }
        retryAttempt = 0;
        const models = row.availableModels;
        setCatalog(
          models === undefined
            ? null // Older hosts can answer with an unscoped overview.
            : {
                scope,
                routeKey: requestedRoute,
                models,
                ordinary: withoutPersistent(models),
                stale: false,
              },
        );
      } catch {
        if (!cancelled && started === generation) scheduleRetry();
      } finally {
        inFlight = false;
        drain();
      }
    };
    const drain = (): void => {
      if (
        cancelled ||
        inFlight ||
        !queued ||
        retryTimer !== undefined ||
        route === undefined
      )
        return;
      queued = false;
      inFlight = true;
      void read(route);
    };
    const queueRead = (): void => {
      queued = true;
      drain();
    };
    const quiet = createQuietRefresh(queueRead, {
      quietMs: COMPUTER_CHANGE_QUIET_MS,
      maxWaitMs: COMPUTER_CHANGE_MAX_WAIT_MS,
    });
    const scheduleRetry = (): void => {
      quiet.cancel();
      const delay = RETRY_DELAYS_MS[retryAttempt];
      if (delay === undefined) {
        queued = false;
        return;
      }
      retryAttempt += 1;
      queued = true;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        drain();
      }, delay);
    };
    const invalidate = (): void => {
      generation += 1;
      setCatalog((current) =>
        current?.scope === scope &&
        !current.stale &&
        current.models !== current.ordinary
          ? { ...current, stale: true }
          : current,
      );
      // An already queued read (including a retry) will use the newest route
      // and generation. Stale pushes cannot bring a retry forward.
      if (route !== undefined && !queued && initialTimer === undefined) {
        if (!inFlight && retryAttempt === RETRY_DELAYS_MS.length)
          retryAttempt = 0;
        quiet.request();
      }
    };
    updateRoute.current = (key): void => {
      if (route === key) return;
      if (route !== undefined) {
        route = key;
        invalidate();
        return;
      }
      route = key;
      initialTimer = setTimeout(() => {
        initialTimer = undefined;
        queueRead();
      }, REMOTE_CONTROL_STATE_REQUEST_DEBOUNCE_MS);
    };
    const stop = scope.child.subscribe('session.snapshot-stale', invalidate);
    return () => {
      cancelled = true;
      updateRoute.current = null;
      stop();
      quiet.cancel();
      clearTimeout(initialTimer);
      clearTimeout(retryTimer);
    };
  }, [scope]);
  useLayoutEffect(() => {
    if (routeKey !== undefined) updateRoute.current?.(routeKey);
  }, [scope, routeKey]);

  if (catalog === null || catalog.scope !== scope)
    return (
      selected?.availableModels && withoutPersistent(selected.availableModels)
    );
  return catalog.stale || catalog.routeKey !== routeKey
    ? catalog.ordinary
    : catalog.models;
}
