import { useEffect, useSyncExternalStore } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { currentAiCreditsUsageRequestVersion } from '@/hooks/useAiCreditsUsage';
import { announceAiCreditsChanged } from '@/lib/aiCreditsChanged';
import { mayChangeCanopyCloudIdentity } from '@/lib/canopyCloudAccountChange';
import { useNavigationStore } from '@/stores/navigationStore';

type AiCreditsSettingsCloseRereadPhase = 'idle' | 'awaiting-close' | 'reading';

interface AiCreditsSettingsCloseRereadSnapshot {
  readonly phase: AiCreditsSettingsCloseRereadPhase;
  readonly session: number;
  readonly readFromVersion: number | null;
}

let snapshot: AiCreditsSettingsCloseRereadSnapshot = {
  phase: 'idle',
  session: 0,
  readFromVersion: null,
};
const listeners = new Set<() => void>();
let stopSettingsCloseReread: (() => void) | null = null;

function publish(next: AiCreditsSettingsCloseRereadSnapshot): void {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AiCreditsSettingsCloseRereadSnapshot {
  return snapshot;
}

function armSettingsCloseReread(): void {
  if (stopSettingsCloseReread !== null) return;
  const unsubscribe = useNavigationStore.subscribe((state, previous) => {
    if (!previous.settingsOpen || state.settingsOpen) return;
    unsubscribe();
    stopSettingsCloseReread = null;
    const awaitingSession =
      snapshot.phase === 'awaiting-close' ? snapshot.session : null;
    announceAiCreditsChanged();
    if (
      awaitingSession !== null &&
      snapshot.phase === 'awaiting-close' &&
      snapshot.session === awaitingSession
    ) {
      publish({
        phase: 'reading',
        session: awaitingSession,
        readFromVersion: currentAiCreditsUsageRequestVersion(),
      });
    }
  });
  stopSettingsCloseReread = unsubscribe;
}

export function rereadAiCreditsWhenSettingsCloses(): void {
  armSettingsCloseReread();
}

export function noteAiCreditsPaymentHandoff(): void {
  if (!useNavigationStore.getState().settingsOpen) return;
  if (snapshot.phase !== 'awaiting-close') {
    publish({
      phase: 'awaiting-close',
      session: snapshot.session + 1,
      readFromVersion: null,
    });
  }
  armSettingsCloseReread();
}

function settleAiCreditsSettingsCloseReread(session: number): void {
  if (snapshot.phase !== 'reading' || snapshot.session !== session) return;
  publish({ phase: 'idle', session, readFromVersion: null });
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener(
    CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
    (event: Event): void => {
      if (snapshot.phase === 'idle' || !mayChangeCanopyCloudIdentity(event))
        return;
      publish({
        phase: 'idle',
        session: snapshot.session + 1,
        readFromVersion: null,
      });
    },
  );
}

export function useAiCreditsSettingsCloseChecking(
  readVersion: number | null,
): boolean {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const settled =
    current.phase === 'reading' &&
    current.readFromVersion !== null &&
    readVersion !== null &&
    readVersion >= current.readFromVersion;
  useEffect(() => {
    if (settled) settleAiCreditsSettingsCloseReread(current.session);
  }, [settled, current.session]);
  return current.phase !== 'idle' && !settled;
}
