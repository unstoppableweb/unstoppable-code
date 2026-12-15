import { useEffect, useSyncExternalStore } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { currentAiCreditsUsageRequestVersion } from '@/hooks/useAiCreditsUsage';
import { announceAiCreditsChanged } from '@/lib/aiCreditsChanged';
import { mayChangeCanopyCloudIdentity } from '@/lib/canopyCloudAccountChange';
import { useNavigationStore } from '@/stores/navigationStore';

/**
 * Where a payment hand-off's balance check stands (CAN-9362).
 *
 * - `idle`: nothing to check.
 * - `awaiting-close`: a payment hand-off started in Settings, which is still
 *   open; the re-read runs when it closes.
 * - `reading`: Settings closed and the re-read was announced. It ends when
 *   the account menu shows a balance read that started after the announcement.
 */
type AiCreditsSettingsCloseRereadPhase = 'idle' | 'awaiting-close' | 'reading';

interface AiCreditsSettingsCloseRereadSnapshot {
  readonly phase: AiCreditsSettingsCloseRereadPhase;
  /**
   * Advances with each hand-off that starts a new check, and when the account
   * may have changed, so an older read can't end a newer check.
   */
  readonly session: number;
  /**
   * While `reading`: the usage read version taken right after the
   * announcement. A balance read at or after it is the post-close read.
   */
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

/**
 * Re-read AI Credits once Settings closes (CAN-4691, CAN-9362). A top-up
 * started there still finishes in the browser, and the surfaces behind
 * Settings stay mounted holding a conclusive answer that nothing re-reads on
 * a timer (the availability TTL applies only when a consumer re-runs its
 * read). Announced through the same `announceAiCreditsChanged` the
 * browser-return probe uses, so usage, account and model-library surfaces
 * refresh too. Unlike that probe it announces on close whether or not
 * anything was bought: there is no prior read to compare against, and one
 * extra refresh per Settings visit is cheap.
 *
 * One-shot and shared: every caller arms the same slot, so an in-app billing
 * open and any number of hand-offs in one Settings session refresh once. The
 * slot is cleared before announcing, so a later Settings visit does not
 * re-read again, and a purchase that lands after the close shows up only on a
 * later read.
 */
function armSettingsCloseReread(): void {
  if (stopSettingsCloseReread !== null) return;
  const unsubscribe = useNavigationStore.subscribe((state, previous) => {
    if (!previous.settingsOpen || state.settingsOpen) return;
    unsubscribe();
    stopSettingsCloseReread = null;
    const awaitingSession =
      snapshot.phase === 'awaiting-close' ? snapshot.session : null;
    // Checking stays on across the synchronous announcement, so no render in
    // between can offer the purchase again.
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

/**
 * Re-read AI Credits when Settings next closes, after billing opened inside
 * Settings. It does not hold the balance as checking: opening billing is not
 * a payment.
 */
export function rereadAiCreditsWhenSettingsCloses(): void {
  armSettingsCloseReread();
}

/**
 * A payment hand-off (Buy credits or Manage automatic top-up) is starting
 * from the open Settings overlay. Re-reads AI Credits when Settings closes,
 * and until that read settles the account menu shows the balance as checking
 * rather than offering another purchase. Does nothing while Settings is
 * closed. A hand-off during a check already waiting for the close joins it.
 */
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

// A possible identity change ends the previous account's check, and its
// pending read can no longer end a later one. The armed close refresh stays:
// it is cheap and does not claim anything. The announcement made here is a
// `same-account-refresh`, which is not an identity change.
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

/**
 * Whether the account menu's AI Credits balance is being checked after a
 * payment hand-off (CAN-9362). Pass the `readVersion` of the
 * `useAiCreditsUsage()` result the menu shows: the check ends once that
 * snapshot comes from a read started after the close announcement, whether
 * it found credits, a zero, or nothing.
 */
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
