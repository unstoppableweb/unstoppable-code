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

/*
 * CAN-10582: the renderer never holds the saved Linear key. It reads whether
 * one is saved, and asks main for the saved key's verdict, which core-daemon
 * computes over its mirror. Every surface shares one verdict. A connection
 * change in this window drops it; a presence read showing a newer key
 * revision (a key written from another window or a Remote Control client)
 * drops it too, so the next reader checks again.
 */

let cache: LinearStatus | null = null;
let pending: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<() => void>();
// Lives as long as the cache: a save that lands after the last reader
// unmounts must still drop the verdict it outdated.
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
    .catch(
      (): LinearStatus => ({
        authenticated: false,
        displayName: null,
        error: 'Failed to validate token.',
      }),
    )
    .then((status) => {
      if (started !== generation) return;
      cache = status;
      pending = null;
      emit();
    });
}

/**
 * Reads whether a Linear key is saved. Every presence read goes through here,
 * so a revision newer than the verdict's drops it.
 */
export async function readLinearCredentialPresence(): Promise<
  LinearCredentialPresence | CredentialReadFailure
> {
  const presence = await window.api.loadLinearToken();
  if (presence.success) noteRevision(presence.revision);
  return presence;
}

function noteRevision(revision: number): void {
  // A read that started before a newer one answered says nothing new.
  if (knownRevision !== null && revision <= knownRevision) return;
  knownRevision = revision;
  if (cache !== null || pending !== null) invalidateLinearStatusCache();
}

/** Drops the saved key's verdict; mounted readers check again. */
export function invalidateLinearStatusCache(): void {
  generation += 1;
  cache = null;
  pending = null;
  emit();
}

/**
 * The saved Linear key's verdict, or null while it is checked or when no key
 * is saved. `recheck` drops the verdict and checks again.
 */
export function useSavedLinearStatus(stored: boolean): {
  status: LinearStatus | null;
  recheck: () => void;
} {
  const status = useSyncExternalStore(subscribe, readCache);
  // An invalidation during a running check leaves `status` null both before
  // and after, so the generation is what re-runs the check.
  const checkGeneration = useSyncExternalStore(subscribe, readGeneration);
  useEffect(() => {
    if (stored && status === null) checkSavedKey();
  }, [stored, status, checkGeneration]);
  const recheck = useCallback((): void => invalidateLinearStatusCache(), []);
  return { status: stored ? status : null, recheck };
}

/**
 * Whether Linear is usable right now — the one place any Linear-gated surface
 * should ask, instead of re-implementing the "is a key saved, then check it"
 * dance locally.
 *
 * Presence is re-read on `LINEAR_CONNECTION_CHANGED_EVENT` as well as at
 * mount. Without that, long-lived surfaces (the Home branch picker and the
 * composer `+` menu both sit inside page trees that stay mounted while the
 * Settings overlay is open) keep serving their mount-time snapshot and go on
 * telling the user to connect a key they already connected.
 */
export function useLinearAvailability(): {
  status: LinearStatus | null;
  available: boolean;
  /**
   * False until the presence read resolves. `status === null` alone cannot
   * distinguish "still loading" from "no key saved" — with no key the status
   * stays null forever — so status-chip surfaces (the CAN-788 checklist
   * provider rows) need this to avoid presenting either a permanent
   * "Checking" or a premature "Not connected".
   */
  tokenLoaded: boolean;
  /** A key is saved (it may still fail its check). */
  tokenPresent: boolean;
  /** Failed secure-storage reads are unknown connection state. */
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
          // Leave Linear disabled. IPC can fail on decryption/safeStorage
          // errors, and an unhandled rejection here would surface as a
          // renderer error. The read still counts as resolved so consumers
          // stop reporting a loading state.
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
