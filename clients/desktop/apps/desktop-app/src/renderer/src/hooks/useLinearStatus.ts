import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type {
  CredentialReadFailure,
  LinearCredentialPresence,
  LinearStatus,
} from '@canopy/desktop-shared/types';
import {
  LINEAR_CONNECTION_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';

let cache: LinearStatus | null = null;
let pending: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<() => void>();
let watchingConnectionChange = false;
let knownRevision: number | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!watchingConnectionChange) {
    watchingConnectionChange = true;
    subscribeToConnectionChange(
      LINEAR_CONNECTION_CHANGED_EVENT,
      invalidateLinearStatusCache,
    );
  }
  return (): void => {
    listeners.delete(listener);
  };
}

function readCache(): LinearStatus | null {
  return cache;
}

function readGeneration(): number {
  return generation;
}

function checkSavedKey(): void {
  if (cache !== null || pending !== null) return;
  const started = generation;
  pending = window.api
    .validateLinearToken()
    .catch((): LinearStatus => ({
      authenticated: false,
      displayName: null,
      error: 'Failed to validate token.',
    }))
    .then((status) => {
      if (started !== generation) return;
      cache = status;
      pending = null;
      emit();
    });
}

export async function readLinearCredentialPresence(): Promise<
  LinearCredentialPresence | CredentialReadFailure
> {
  const presence = await window.api.loadLinearToken();
  if (presence.success) noteRevision(presence.revision);
  return presence;
}

function noteRevision(revision: number): void {
  if (knownRevision !== null && revision <= knownRevision) return;
  knownRevision = revision;
  if (cache !== null || pending !== null) invalidateLinearStatusCache();
}

export function invalidateLinearStatusCache(): void {
  generation += 1;
  cache = null;
  pending = null;
  emit();
}

export function useSavedLinearStatus(stored: boolean): {
  status: LinearStatus | null;
  recheck: () => void;
} {
  const status = useSyncExternalStore(subscribe, readCache);
  const checkGeneration = useSyncExternalStore(subscribe, readGeneration);
  useEffect(() => {
    if (stored && status === null) checkSavedKey();
  }, [stored, status, checkGeneration]);
  const recheck = useCallback((): void => invalidateLinearStatusCache(), []);
  return { status: stored ? status : null, recheck };
}

export function useLinearAvailability(): {
  status: LinearStatus | null;
  available: boolean;
  tokenLoaded: boolean;
  tokenPresent: boolean;
  tokenReadFailed: boolean;
} {
  const [presence, setPresence] = useState<{
    loaded: boolean;
    stored: boolean;
    failed: boolean;
  }>({ loaded: false, stored: false, failed: false });

  useEffect(() => {
    let cancelled = false;
    let reloadSequence = 0;
    const reload = (): void => {
      const sequence = ++reloadSequence;
      readLinearCredentialPresence()
        .then((next) => {
          if (!cancelled && sequence === reloadSequence) {
            setPresence({
              loaded: true,
              stored: next.success && next.stored,
              failed: !next.success,
            });
          }
        })
        .catch(() => {
          if (!cancelled && sequence === reloadSequence) {
            setPresence({ loaded: true, stored: false, failed: true });
          }
        });
    };
    reload();
    const unsubscribe = subscribeToConnectionChange(
      LINEAR_CONNECTION_CHANGED_EVENT,
      reload,
    );
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const { status } = useSavedLinearStatus(presence.stored);
  return {
    status,
    available: status?.authenticated === true,
    tokenLoaded: presence.loaded,
    tokenPresent: presence.stored,
    tokenReadFailed: presence.failed,
  };
}
