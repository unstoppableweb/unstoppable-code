import { createHash } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { CANOPY_SCOPED_PRINCIPAL_PREFIX } from '@canopy/core-runtime/node';

const MAX_RUNNING_PER_BROWSER = 4;

export function scopedPrincipalId(recordId: string, browser?: string): string {
  const own = `${CANOPY_SCOPED_PRINCIPAL_PREFIX}${recordId}`;
  return browser === undefined
    ? own
    : `${own}:${createHash('sha256').update(browser).digest('hex')}`;
}

const browserOf = (callerId: string): string | undefined =>
  callerId.slice(CANOPY_SCOPED_PRINCIPAL_PREFIX.length).split(':')[1];

export function sharesBrowser(callerId: string, other: string): boolean {
  const browser = browserOf(callerId);
  return (
    callerId === other ||
    (browser !== undefined && browser === browserOf(other))
  );
}

export function scopedRunningLimit(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: `This browser already has ${MAX_RUNNING_PER_BROWSER} replies running. Wait for one to finish, or stop one, then send again.`,
    details: { reason: 'scoped_running_limit' },
    retry: { kind: 'never' },
  });
}

export interface ScopedCallerRuns {
  note(attemptRef: string, callerId: string, isLive: () => boolean): void;
  fits(callerId: string, reserved: ReadonlyMap<string, number>): boolean;
}

export function createScopedCallerRuns(): ScopedCallerRuns {
  const sent = new Map<
    string,
    { readonly callerId: string; readonly isLive: () => boolean }
  >();
  return {
    note: (attemptRef, callerId, isLive) => {
      if (browserOf(callerId) !== undefined)
        sent.set(attemptRef, { callerId, isLive });
    },
    fits: (callerId, reserved) => {
      if (browserOf(callerId) === undefined) return true;
      let count = 0;
      for (const [other, places] of reserved)
        if (sharesBrowser(callerId, other)) count += places;
      for (const [attemptRef, one] of Array.from(sent))
        if (!one.isLive()) sent.delete(attemptRef);
        else if (sharesBrowser(callerId, one.callerId)) count += 1;
      return count <= MAX_RUNNING_PER_BROWSER;
    },
  };
}
