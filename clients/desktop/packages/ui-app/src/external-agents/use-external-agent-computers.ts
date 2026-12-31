'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ExternalAgentComputer,
  ExternalAgentConnectionSummary,
} from '@canopy/protocol/external-agents';
import type { ExternalAgentComputersClient } from '@canopy/app-core';

const POLL_MS = 10_000;
const POLL_WINDOW_MS = 300_000;
const MIN_REFRESH_GAP_MS = 2_000;
const IN_FLIGHT_STALE_MS = 30_000;

export interface ExternalAgentComputersState {
  readonly computers: readonly ExternalAgentComputer[] | null;
  readonly problem: boolean;
  readonly load: () => Promise<void>;
  readonly setPaused: (paused: boolean) => void;
}

export function computersNeedWatching(
  state: Pick<ExternalAgentComputersState, 'computers'>,
): boolean {
  const { computers } = state;
  if (computers === null) return false;
  if (computers.length === 0) return true;
  return computers.some(
    (computer) => !(computer.agents === 'connected' && computer.online),
  );
}

function hasDeviceAccess(connection: ExternalAgentConnectionSummary): boolean {
  const desktops = connection.access.desktops;
  return desktops === 'all' || (typeof desktops === 'number' && desktops > 0);
}

export function shouldShowConnectComputerNotice(
  connections: readonly ExternalAgentConnectionSummary[],
  state: Pick<ExternalAgentComputersState, 'computers'> | undefined,
): boolean {
  if (state === undefined || state.computers === null) return false;
  const needsComputer = connections.some(
    (connection) =>
      connection.server === 'tasks' &&
      connection.status === 'active' &&
      hasDeviceAccess(connection),
  );
  if (!needsComputer) return false;
  return !state.computers.some((computer) => computer.agents === 'connected');
}

interface ListSnapshot {
  readonly computers: readonly ExternalAgentComputer[] | null;
  readonly problem: boolean;
}

const EMPTY: ListSnapshot = { computers: null, problem: false };

export function useExternalAgentComputers(
  client: ExternalAgentComputersClient | undefined,
): ExternalAgentComputersState {
  const [snapshot, setSnapshot] = useState<ListSnapshot>(EMPTY);
  const snapshotRef = useRef<ListSnapshot>(EMPTY);
  const generationRef = useRef(0);
  const mountedRef = useRef(false);
  const inFlightSinceRef = useRef<number | null>(null);
  const lastAppliedAtRef = useRef(0);
  const pausedRef = useRef(false);
  const pollUntilRef = useRef(0);
  const scheduleRef = useRef<() => void>(() => undefined);

  const apply = useCallback((next: ListSnapshot): void => {
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  const request = useCallback(
    async (explicit: boolean): Promise<void> => {
      if (client === undefined) return;
      generationRef.current += 1;
      const generation = generationRef.current;
      inFlightSinceRef.current = Date.now();
      const result = await client.list();
      if (!mountedRef.current || generation !== generationRef.current) return;
      inFlightSinceRef.current = null;
      lastAppliedAtRef.current = Date.now();
      if (result.ok) {
        apply({ computers: result.value.computers, problem: false });
      } else if (explicit) {
        apply({ ...snapshotRef.current, problem: true });
      }
      scheduleRef.current();
    },
    [apply, client],
  );

  const load = useCallback(async (): Promise<void> => {
    pollUntilRef.current = Date.now() + POLL_WINDOW_MS;
    await request(true);
  }, [request]);

  const setPaused = useCallback((paused: boolean): void => {
    pausedRef.current = paused;
  }, []);

  useEffect(() => {
    snapshotRef.current = EMPTY;
    setSnapshot(EMPTY);
    if (client === undefined) return undefined;
    mountedRef.current = true;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    inFlightSinceRef.current = null;
    lastAppliedAtRef.current = 0;

    const inFlight = (): boolean => {
      const since = inFlightSinceRef.current;
      return since !== null && Date.now() - since < IN_FLIGHT_STALE_MS;
    };

    const clearTimer = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };

    const schedule = (): void => {
      clearTimer();
      if (disposed || document.visibilityState === 'hidden') return;
      if (!computersNeedWatching(snapshotRef.current)) return;
      const remaining = pollUntilRef.current - Date.now();
      if (remaining <= 0) return;
      timer = setTimeout(
        () => {
          timer = null;
          if (Date.now() >= pollUntilRef.current) return;
          if (pausedRef.current || inFlight()) {
            schedule();
            return;
          }
          void request(false);
        },
        Math.min(POLL_MS, remaining),
      );
    };
    scheduleRef.current = schedule;

    const background = (): void => {
      if (disposed || inFlight()) return;
      if (pausedRef.current) {
        schedule();
        return;
      }
      void request(false);
    };

    const onReturn = (): void => {
      if (disposed) return;
      if (document.visibilityState === 'hidden') {
        clearTimer();
        return;
      }
      pollUntilRef.current = Date.now() + POLL_WINDOW_MS;
      if (Date.now() - lastAppliedAtRef.current < MIN_REFRESH_GAP_MS) {
        schedule();
        return;
      }
      background();
    };

    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    pollUntilRef.current = Date.now() + POLL_WINDOW_MS;
    void request(true);

    return (): void => {
      disposed = true;
      mountedRef.current = false;
      scheduleRef.current = (): void => undefined;
      generationRef.current += 1;
      inFlightSinceRef.current = null;
      clearTimer();
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [client, request]);

  return {
    computers: snapshot.computers,
    problem: snapshot.problem,
    load,
    setPaused,
  };
}
