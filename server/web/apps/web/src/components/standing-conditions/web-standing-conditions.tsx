'use client';

import { useEffect, useMemo, useState, type JSX } from 'react';
import {
  OFFLINE_STANDING_CONDITION,
  standingConditionToast,
  useOnlineStatus,
  visibleStandingConditions,
  useStandingConditions,
  type StandingConditionInput,
} from '@canopy/ui-app/standing-conditions';
import {
  ToastHost,
  type PinnedToast,
} from '@/components/remote-control/notifications/ToastHost';
import { createToastStore } from '@/components/remote-control/notifications/toast-store';
import {
  publishStandingConditionPins,
  usePageToastHostMounted,
} from './standing-condition-pins';

const OFFLINE_INPUTS: readonly StandingConditionInput[] = [
  OFFLINE_STANDING_CONDITION,
];
const ONLINE_INPUTS: readonly StandingConditionInput[] = [];
const NO_PINNED: readonly PinnedToast[] = [];

// The app-level stack carries only the standing condition, and only while no
// page stack is mounted; a page's own stack carries it otherwise.
const appToastStore = createToastStore();

/**
 * The top standing condition as a pinned card in a toast stack (CAN-6361),
 * the same card desktop shows. Device offline only: web has no local
 * runtimes or activity sync, and an expired session redirects on the next
 * navigation, so the card has no action, count or reference. Imported
 * statically, since a chunk loaded after going offline could never arrive.
 * Offline is not reported because the web's surfaced-error port is
 * unregistered (CAN-5813). Closing the card is owned here, not by the stack
 * that shows it, so it holds when the carrying stack changes.
 */
export function WebStandingConditions(): JSX.Element | null {
  const online = useOnlineStatus();
  const conditions = useStandingConditions(
    online ? ONLINE_INPUTS : OFFLINE_INPUTS,
  );
  // Closed here, once, so the close holds whichever stack carries the card.
  // It lasts while the closed condition stays on top.
  const [closedReference, setClosedReference] = useState<string | null>(null);
  const topReference =
    visibleStandingConditions(conditions)[0]?.error.referenceId;
  if (closedReference !== null && topReference !== closedReference) {
    setClosedReference(null);
  }
  const pinned = useMemo<readonly PinnedToast[]>(() => {
    const toast = standingConditionToast(conditions, closedReference);
    if (toast === null) return NO_PINNED;
    const reference = toast.error.referenceId;
    return [
      {
        id: toast.id,
        type: toast.type,
        title: toast.title,
        message: toast.message,
        testId: 'standing-conditions-toast',
        onDismiss: (): void => setClosedReference(reference),
      },
    ];
  }, [conditions, closedReference]);
  useEffect(() => {
    publishStandingConditionPins(pinned);
  }, [pinned]);
  useEffect(() => (): void => publishStandingConditionPins(NO_PINNED), []);
  const pageHostMounted = usePageToastHostMounted();
  return pageHostMounted ? null : <ToastHost store={appToastStore} appLevel />;
}
