'use client';

import { useEffect, useState, type JSX } from 'react';
import { useRouter } from 'next/navigation';
import {
  clearPendingSignOut,
  hasPendingSignOut,
  SIGNED_OUT_LOGIN_URL,
  signOutOnServer,
  startPendingSignOutRetry,
} from './sign-out';

export type FinishSignOutState = 'done' | 'finishing' | 'failed';

/** `stopped` when the user started a sign-in before the retry finished. */
type FinishOutcome = 'confirmed' | 'failed' | 'stopped';

/**
 * The tab's one in-flight finish, so a remounted login page (React runs
 * effects twice in development) doesn't send the sign-out twice.
 */
let finishing: Promise<FinishOutcome> | null = null;

/** Finishes this tab's pending sign-out, or null when it has none. */
function finishPendingSignOut(): Promise<FinishOutcome> | null {
  if (finishing) return finishing;
  if (!hasPendingSignOut()) return null;
  const stop = startPendingSignOutRetry();
  const finish = signOutOnServer(stop).then((confirmed): FinishOutcome => {
    finishing = null;
    if (stop.aborted) return 'stopped';
    // The intent stays until the server confirms, so a reload, even one
    // during this request, tries again.
    if (confirmed) clearPendingSignOut();
    return confirmed ? 'confirmed' : 'failed';
  });
  finishing = finish;
  return finish;
}

/**
 * Finishes, on the login page, a sign-out the server didn't confirm before
 * the user left (CAN-6370). Only the tab that started it repeats the server
 * sign-out, which is safe because it is idempotent; once confirmed, the
 * landing becomes an ordinary signed-out one. An unconfirmed landing this tab
 * didn't start is dropped, so the server decides whether the visitor is
 * still signed in.
 */
export function useFinishSignOut(unconfirmed: boolean): FinishSignOutState {
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!unconfirmed) {
      // Any other login landing starts a new sign-in, which a sign-out left
      // over from an earlier session must not end.
      clearPendingSignOut();
      return;
    }
    const finish = finishPendingSignOut();
    if (!finish) {
      router.replace('/login');
      return;
    }
    let current = true;
    void finish.then((outcome) => {
      // A stopped retry leaves the page to the sign-in under way.
      if (!current || outcome === 'stopped') return;
      if (outcome === 'confirmed') router.replace(SIGNED_OUT_LOGIN_URL);
      else setFailed(true);
    });
    return (): void => {
      current = false;
    };
  }, [unconfirmed, router]);
  if (!unconfirmed) return 'done';
  return failed ? 'failed' : 'finishing';
}

/** A quiet line while the sign-out finishes, and if it can't. */
export function FinishSignOutNotice({
  state,
}: {
  readonly state: FinishSignOutState;
}): JSX.Element | null {
  if (state === 'done') return null;
  return (
    <p
      className="text-xs text-pretty fg-secondary"
      role="status"
      data-testid="login-finish-sign-out"
    >
      {state === 'finishing'
        ? 'Finishing signing you out…'
        : "Couldn't confirm the sign-out with the server. Reload this page to try again."}
    </p>
  );
}
