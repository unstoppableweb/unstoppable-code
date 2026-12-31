import type { CoreChatTurnLaunchOpening } from '@canopy/protocol/canopy-core';

const WAKE_AGAIN_MS = 250;

export interface PendingMainClaim {
  readonly workflowStartsFresh?: true;
  readonly attemptRef: string;
  readonly launchRequestId: string;
  readonly peerSessionId: string;
  readonly marked?: true;
  readonly approvalMode: 'ask' | 'auto' | 'full-access';
  readonly opening?: CoreChatTurnLaunchOpening;
  readonly approvalDefault?: () => Promise<string | undefined>;
  readonly recheck?: () => Promise<void>;
}

export type MainClaimWait<R> =
  | { readonly kind: 'launched'; readonly result: R }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'not_dispatched' }
  | { readonly kind: 'spent' };

export interface MainClaimRegistry<R> {
  wait(
    claim: PendingMainClaim,
    wake: () => void,
    timeoutMs: number,
  ): Promise<MainClaimWait<R>>;
  waits(attemptRef: string): boolean;
  take(attemptRef: string): PendingMainClaim | undefined;
  settle(attemptRef: string, outcome: MainClaimWait<R>): void;
  dropPeers(gone: (peerSessionId: string) => boolean): void;
}

export function createMainClaimRegistry<R>(): MainClaimRegistry<R> {
  const pending = new Map<
    string,
    {
      readonly claim: PendingMainClaim;
      readonly done: Promise<MainClaimWait<R>>;
      readonly resolve: (outcome: MainClaimWait<R>) => void;
      taken: boolean;
    }
  >();
  return {
    wait: (claim, wake, timeoutMs) => {
      const existing = pending.get(claim.attemptRef);
      if (existing)
        return existing.claim.launchRequestId === claim.launchRequestId
          ? existing.done
          : Promise.resolve({ kind: 'spent' });
      let resolve: (outcome: MainClaimWait<R>) => void = () => undefined;
      const done = new Promise<MainClaimWait<R>>((settle) => {
        resolve = settle;
      });
      const entry = { claim, done, resolve, taken: false };
      pending.set(claim.attemptRef, entry);
      const timer = setTimeout(() => {
        if (entry.taken || pending.get(claim.attemptRef) !== entry) return;
        pending.delete(claim.attemptRef);
        resolve({ kind: 'not_dispatched' });
      }, timeoutMs);
      timer.unref?.();
      const again = setInterval(() => {
        if (entry.taken || pending.get(claim.attemptRef) !== entry) return;
        wake();
      }, WAKE_AGAIN_MS);
      again.unref?.();
      void done.finally(() => {
        clearTimeout(timer);
        clearInterval(again);
      });
      wake();
      return done;
    },
    waits: (attemptRef) => pending.has(attemptRef),
    take: (attemptRef) => {
      const entry = pending.get(attemptRef);
      if (!entry || entry.taken) return undefined;
      entry.taken = true;
      return entry.claim;
    },
    settle: (attemptRef, outcome) => {
      const entry = pending.get(attemptRef);
      if (!entry) return;
      pending.delete(attemptRef);
      entry.resolve(outcome);
    },
    dropPeers: (gone) => {
      for (const [attemptRef, entry] of [...pending])
        if (!entry.taken && gone(entry.claim.peerSessionId)) {
          pending.delete(attemptRef);
          entry.resolve({ kind: 'not_dispatched' });
        }
    },
  };
}
