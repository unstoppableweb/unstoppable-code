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
}

interface DirectProviderUsage extends DirectProviderUsageControls {
  readonly projection: RemoteControlProviderUsageProjection | undefined;
}

interface Held {
  readonly child: CanopyClient;
  readonly epoch: number;
  readonly projection?: RemoteControlProviderUsageProjection;
  readonly hostOutdated: boolean;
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
  const currentRef = useRef({ child, open, epoch });
  const inFlightRef = useRef<{
    readonly child: CanopyClient;
    readonly epoch: number;
  } | null>(null);
  useEffect(() => {
    currentRef.current = { child, open, epoch };
  });

  const store = useCallback(
    (
      from: CanopyClient,
      fromEpoch: number,
      update: (previous: Held | null) => Held | null,
    ): void => {
      const current = currentRef.current;
      if (current.child !== from || current.epoch !== fromEpoch) return;
      setHeld((previous) =>
        update(
          previous?.child === from && previous.epoch === fromEpoch
            ? previous
            : null,
        ),
      );
    },
    [],
  );

  const applyFrom = useCallback(
    (
      from: CanopyClient,
      fromEpoch: number,
      projection: RemoteControlProviderUsageProjection,
    ): void =>
      store(from, fromEpoch, (previous) =>
        previous !== null &&
        !providerUsageSupersedes(previous.projection, projection)
          ? previous
          : { child: from, epoch: fromEpoch, projection, hostOutdated: false },
      ),
    [store],
  );

  const apply = useCallback(
    (projection: RemoteControlProviderUsageProjection): void => {
      const {
        child: from,
        open: isOpen,
        epoch: fromEpoch,
      } = currentRef.current;
      if (from !== null && isOpen) applyFrom(from, fromEpoch, projection);
    },
    [applyFrom],
  );

  const load = useCallback((): void => {
    const { child: from, open: isOpen, epoch: fromEpoch } = currentRef.current;
    if (from === null || !isOpen) return;
    const inFlight = inFlightRef.current;
    if (inFlight?.child === from && inFlight.epoch === fromEpoch) return;
    const request = { child: from, epoch: fromEpoch };
    inFlightRef.current = request;
    void from
      .query('providerUsage.get', {})
      .then(
        (projection) => applyFrom(from, fromEpoch, projection),
        (error: unknown) => {
          if (!isRemoteChannelUnavailable(error)) return;
          store(from, fromEpoch, (previous) => ({
            child: from,
            epoch: fromEpoch,
            ...(previous?.projection
              ? { projection: previous.projection }
              : {}),
            hostOutdated: true,
          }));
        },
      )
      .finally(() => {
        if (inFlightRef.current === request) inFlightRef.current = null;
      });
  }, [applyFrom, store]);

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
    () => ({ projection, hostOutdated, load, apply }),
    [projection, hostOutdated, load, apply],
  );
}
