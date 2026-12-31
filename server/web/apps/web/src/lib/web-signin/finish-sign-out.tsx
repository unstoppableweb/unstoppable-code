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

type FinishOutcome = 'confirmed' | 'failed' | 'stopped';

let finishing: Promise<FinishOutcome> | null = null;

function finishPendingSignOut(): Promise<FinishOutcome> | null {
  if (finishing) return finishing;
  if (!hasPendingSignOut()) return null;
  const stop = startPendingSignOutRetry();
  const finish = signOutOnServer(stop).then((confirmed): FinishOutcome => {
    finishing = null;
    if (stop.aborted) return 'stopped';
    if (confirmed) clearPendingSignOut();
    return confirmed ? 'confirmed' : 'failed';
  });
  finishing = finish;
  return finish;
}

export function useFinishSignOut(unconfirmed: boolean): FinishSignOutState {
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!unconfirmed) {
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
