'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type { RemoteControlProviderUsageProjection } from '@canopy/protocol/remote-control/shell';
import { isRemoteChannelUnavailable } from '@/lib/canopy-client/remote-channel-unavailable';

/**
 * The Usage panel's controls for a direct computer's provider quotas
 * (CAN-7433). Quotas get no push: they load when the session opens, when the
 * panel becomes visible, and from each Refresh's reply.
 */
export interface DirectProviderUsageControls {
  /**
   * True once the computer refused the read as an older host
   * (`remote_channel_unavailable`). Any other failure leaves it false, so the
   * panel keeps its usual state and the next load can retry.
   */
  readonly hostOutdated: boolean;
  /** Loads the projection; a second call while one runs joins it. */
  readonly load: () => void;
  /** Applies a projection a Refresh answered, unless a newer one is held. */
  readonly apply: (projection: RemoteControlProviderUsageProjection) => void;
  /** Captures the current applied version at manual Refresh start. */
  readonly beginRefresh: () => number;
  /** Clears stale cached data and triggers bounded retry when a Refresh fails. */
  readonly handleRefreshFailure: (
    error: unknown,
    startedVersion?: number,
  ) => void;
}

interface DirectProviderUsage extends DirectProviderUsageControls {
  readonly projection: RemoteControlProviderUsageProjection | undefined;
}

interface Held {
  readonly child: CanopyClient;
  readonly epoch: number;
  readonly projection?: RemoteControlProviderUsageProjection;
  readonly hostOutdated: boolean;
  readonly cleared?: boolean;
}

function updatedAtMs(
  projection: RemoteControlProviderUsageProjection,
): number | null {
  const ms = Date.parse(projection.updatedAt);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Whether `next` may replace `held`. Parallel refreshes each answer a whole
 * projection, so an older reply never overwrites a newer one; a projection
 * with no readable `updatedAt` applies only when nothing is held.
 */
function providerUsageSupersedes(
  held: RemoteControlProviderUsageProjection | undefined,
  next: RemoteControlProviderUsageProjection,
): boolean {
  if (held === undefined) return true;
  const nextMs = updatedAtMs(next);
  if (nextMs === null) return false;
  const heldMs = updatedAtMs(held);
  return heldMs === null || nextMs >= heldMs;
}

const MAX_AUTO_RETRY_ATTEMPTS = 3;
const DEFAULT_AUTO_RETRY_DELAY_MS = 1_000;
const MIN_AUTO_RETRY_DELAY_MS = 500;
const MAX_AUTO_RETRY_DELAY_MS = 5_000;

/**
 * Returns the bounded retry delay when a direct `providerUsage.get` or
 * `providerUsage.refresh` call failed with a retryable outage (e.g. a timed-out
 * host source read whose snapshot was withdrawn), or `null` when it should not
 * auto-retry. Always honors an explicit `retry.kind === 'never'` directive.
 */
function retryableOutageDelayMs(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const failure =
    'operationFailure' in error &&
    typeof error.operationFailure === 'object' &&
    error.operationFailure !== null
      ? error.operationFailure
      : error;
  const retry =
    'retry' in failure &&
    typeof failure.retry === 'object' &&
    failure.retry !== null
      ? failure.retry
      : null;
  const retryKind =
    retry !== null && 'kind' in retry && typeof retry.kind === 'string'
      ? retry.kind
      : null;
  if (retryKind === 'never') return null;
  const status =
    'status' in failure && typeof failure.status === 'string'
      ? failure.status
      : 'kind' in failure && typeof failure.kind === 'string'
        ? failure.kind
        : null;
  if (retryKind !== 'same_request' && status !== 'unavailable') return null;
  const rawDelay =
    retry !== null && 'delayMs' in retry && typeof retry.delayMs === 'number'
      ? retry.delayMs
      : DEFAULT_AUTO_RETRY_DELAY_MS;
  if (!Number.isFinite(rawDelay)) return DEFAULT_AUTO_RETRY_DELAY_MS;
  return Math.min(
    MAX_AUTO_RETRY_DELAY_MS,
    Math.max(MIN_AUTO_RETRY_DELAY_MS, rawDelay),
  );
}

/**
 * The direct computer's provider quota projection, held per child client and
 * session epoch: a projection read from one computer, or before a drop, never
 * shows for another computer or after the reconnect. One load runs at a time
 * per epoch, and a reply for an epoch that is no longer current is dropped.
 */
export function useDirectProviderUsage({
  child,
  open,
  epoch,
}: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly epoch: number;
}): DirectProviderUsage {
  const [held, setHeld] = useState<Held | null>(null);
  const heldRef = useRef<Held | null>(null);
  const mountedRef = useRef(true);
  const currentRef = useRef({ child, open, epoch });
  const inFlightRef = useRef<{
    readonly child: CanopyClient;
    readonly epoch: number;
  } | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);
  const appliedVersionRef = useRef(0);
  const acceptedLoadVersionRef = useRef(0);
  const loadGenerationRef = useRef(0);
  const startLoadRef = useRef<((fromAutoRetry: boolean) => void) | null>(null);
  useEffect(() => {
    currentRef.current = { child, open, epoch };
  });

  const clearRetryTimer = useCallback((): void => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  useEffect(() => {
    clearRetryTimer();
    retryCountRef.current = 0;
    loadGenerationRef.current += 1;
    inFlightRef.current = null;
    return clearRetryTimer;
  }, [child, open, epoch, clearRetryTimer]);

  const commitHeld = useCallback(
    (from: CanopyClient, fromEpoch: number, next: Held | null): void => {
      if (!mountedRef.current) return;
      const current = currentRef.current;
      if (current.child !== from || current.epoch !== fromEpoch) return;
      heldRef.current = next;
      setHeld(next);
    },
    [],
  );

  const currentHeldFor = useCallback(
    (from: CanopyClient, fromEpoch: number): Held | null => {
      const existing = heldRef.current;
      return existing !== null &&
        existing.child === from &&
        existing.epoch === fromEpoch
        ? existing
        : null;
    },
    [],
  );

  const applyFrom = useCallback(
    (
      from: CanopyClient,
      fromEpoch: number,
      projection: RemoteControlProviderUsageProjection,
      source: 'load' | 'refresh',
      startedLoadGeneration?: number,
    ): void => {
      if (!mountedRef.current) return;
      const current = currentRef.current;
      if (current.child !== from || current.epoch !== fromEpoch) return;
      const previous = currentHeldFor(from, fromEpoch);
      // Drop any load reply that started before a later failure cleared the
      // cached projection, and trigger a fresh verified load instead.
      if (
        source === 'load' &&
        startedLoadGeneration !== undefined &&
        startedLoadGeneration !== loadGenerationRef.current
      ) {
        if (current.open) startLoadRef.current?.(false);
        return;
      }
      // After a load/refresh failure withdrew the cached projection, never let
      // a late manual Refresh reply directly revive potentially retired data;
      // trigger a fresh verified host `providerUsage.get` read instead.
      if (source === 'refresh' && previous?.cleared === true) {
        if (current.open) startLoadRef.current?.(false);
        return;
      }
      if (
        previous !== null &&
        !providerUsageSupersedes(previous.projection, projection)
      ) {
        // Discarded stale reply must not bump `appliedVersionRef` or cancel
        // retry/failure clearing for an active load.
        return;
      }
      clearRetryTimer();
      retryCountRef.current = 0;
      appliedVersionRef.current += 1;
      if (source === 'load') {
        acceptedLoadVersionRef.current += 1;
      }
      commitHeld(from, fromEpoch, {
        child: from,
        epoch: fromEpoch,
        projection,
        hostOutdated: false,
        cleared: false,
      });
    },
    [clearRetryTimer, commitHeld, currentHeldFor],
  );

  const handleFailureFrom = useCallback(
    (
      from: CanopyClient,
      fromEpoch: number,
      error: unknown,
      source: 'load' | 'refresh',
      startedVersion?: number,
      startedLoadGeneration?: number,
    ): void => {
      if (!mountedRef.current) return;
      const current = currentRef.current;
      if (current.child !== from || current.epoch !== fromEpoch) return;
      if (
        startedLoadGeneration !== undefined &&
        startedLoadGeneration !== loadGenerationRef.current
      ) {
        return;
      }
      const previous = currentHeldFor(from, fromEpoch);
      if (isRemoteChannelUnavailable(error)) {
        commitHeld(from, fromEpoch, {
          child: from,
          epoch: fromEpoch,
          ...(previous?.projection ? { projection: previous.projection } : {}),
          hostOutdated: true,
          cleared: previous?.cleared === true,
        });
        return;
      }
      // A failing `load` is superseded only by a newer verified `load` — never
      // by a manual Refresh reply that completed mid-load (which may have
      // started before a host cutover). Conversely, an older manual Refresh
      // failure never wipes a newer verified projection accepted after it began.
      if (
        source === 'load' &&
        startedVersion !== undefined &&
        acceptedLoadVersionRef.current !== startedVersion
      ) {
        return;
      }
      if (
        source === 'refresh' &&
        startedVersion !== undefined &&
        appliedVersionRef.current !== startedVersion
      ) {
        // The projection applied since this Refresh began may come from a load
        // that started before a host cutover, so it is not proof of current
        // usage: keep it on screen, but drop any in-flight load and verify
        // again with a fresh host read, whose failure clears it (CAN-9909).
        loadGenerationRef.current += 1;
        inFlightRef.current = null;
        if (current.open) startLoadRef.current?.(false);
        return;
      }
      // Current usage could not be verified (for example after the host
      // withdrew a retired account's snapshot on timeout): invalidate any
      // earlier in-flight load, clear any cached projection so a retired
      // account never stays visible, and auto-retry a retryable outage while
      // the panel remains open.
      loadGenerationRef.current += 1;
      inFlightRef.current = null;
      commitHeld(from, fromEpoch, {
        child: from,
        epoch: fromEpoch,
        hostOutdated: false,
        cleared: true,
      });
      const delayMs = retryableOutageDelayMs(error);
      if (
        delayMs !== null &&
        mountedRef.current &&
        current.open &&
        retryCountRef.current < MAX_AUTO_RETRY_ATTEMPTS
      ) {
        clearRetryTimer();
        retryCountRef.current += 1;
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (!mountedRef.current) return;
          const latest = currentRef.current;
          if (
            latest.child === from &&
            latest.epoch === fromEpoch &&
            latest.open
          ) {
            startLoadRef.current?.(true);
          }
        }, delayMs);
      }
    },
    [clearRetryTimer, commitHeld, currentHeldFor],
  );

  const startLoad = useCallback(
    (fromAutoRetry: boolean): void => {
      if (!mountedRef.current) return;
      const {
        child: from,
        open: isOpen,
        epoch: fromEpoch,
      } = currentRef.current;
      if (from === null || !isOpen) return;
      const inFlight = inFlightRef.current;
      if (inFlight?.child === from && inFlight.epoch === fromEpoch) return;
      clearRetryTimer();
      if (!fromAutoRetry) retryCountRef.current = 0;
      const startedLoadVersion = acceptedLoadVersionRef.current;
      const startedLoadGeneration = loadGenerationRef.current;
      const request = { child: from, epoch: fromEpoch };
      inFlightRef.current = request;
      void from
        .query('providerUsage.get', {})
        .then(
          (projection) =>
            applyFrom(
              from,
              fromEpoch,
              projection,
              'load',
              startedLoadGeneration,
            ),
          (error: unknown) =>
            handleFailureFrom(
              from,
              fromEpoch,
              error,
              'load',
              startedLoadVersion,
              startedLoadGeneration,
            ),
        )
        .finally(() => {
          if (inFlightRef.current === request) inFlightRef.current = null;
        });
    },
    [applyFrom, clearRetryTimer, handleFailureFrom],
  );

  useEffect(() => {
    startLoadRef.current = startLoad;
  }, [startLoad]);

  // Bind Refresh callbacks to the `(child, epoch)` at render time so a late
  // completion after switching computers or reconnecting never attaches data
  // or clears state for the newly active computer.
  const apply = useCallback(
    (projection: RemoteControlProviderUsageProjection): void => {
      if (child !== null && currentRef.current.open) {
        applyFrom(child, epoch, projection, 'refresh');
      }
    },
    [child, epoch, applyFrom],
  );

  const beginRefresh = useCallback((): number => appliedVersionRef.current, []);

  const handleRefreshFailure = useCallback(
    (error: unknown, startedVersion?: number): void => {
      if (child !== null && currentRef.current.open) {
        handleFailureFrom(child, epoch, error, 'refresh', startedVersion);
      }
    },
    [child, epoch, handleFailureFrom],
  );

  const load = useCallback((): void => {
    startLoad(false);
  }, [startLoad]);

  // Load once per opening of the session.
  useEffect(() => {
    if (child !== null && open) load();
  }, [child, open, epoch, load]);

  const current =
    held !== null && held.child === child && held.epoch === epoch && open
      ? held
      : null;
  const projection = current?.projection;
  const hostOutdated = current?.hostOutdated === true;
  return useMemo(
    () => ({
      projection,
      hostOutdated,
      load,
      apply,
      beginRefresh,
      handleRefreshFailure,
    }),
    [projection, hostOutdated, load, apply, beginRefresh, handleRefreshFailure],
  );
}
