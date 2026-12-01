'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useCreditsPurchase } from '@canopy/ui-app/credits';
import { useGuestGate } from '@/components/guest-gate';
import {
  readSendFunding,
  type SendFundingRead,
} from '@/lib/cloud-client/send-funding';
import {
  recordPaidSendAction,
  type PaidSendCancelReason,
  type PaidSendSurface,
} from '@/lib/paid-send-telemetry';

export type PendingSendFundingStatus =
  | 'idle'
  | 'checking'
  | 'checkout'
  | 'funded'
  | 'abandoned'
  /** Handed to a provider choice (CAN-7502); nothing sends from here. */
  | 'choose-provider';

export interface PendingSendFundingOptions {
  /** A taken `awaitFunding` + `autoSend` draft is waiting on a balance. */
  readonly pending: boolean;
  /** Which send this is, for the funnel (CAN-7493). Defaults to `handoff`. */
  readonly surface?: PaidSendSurface;
  readonly accountKey: string | undefined;
  /** The workspace the send will target, when already known. */
  readonly workspaceLocalId?: string;
  /**
   * Consume the stored auto-send flag; `false` when someone else already did.
   * Called at most once, when the first balance check answers anything but
   * funded, so a view that unmounts before then leaves the send for its next
   * mount.
   */
  readonly claim: () => boolean;
  /**
   * Funded: queue the send. Called at most once per pending send. `claimed`
   * is false when funded at the first check: the caller claims at flush, so
   * a remount before the send goes out still resumes it.
   */
  readonly onFunded: (funded: { readonly claimed: boolean }) => void;
  /**
   * No send. The prompt stays in the composer for a manual send.
   * `organizationId` names the pool a closed checkout or a refused purchase
   * was for. `paid` marks a `checkout_closed` whose payment settled but whose
   * credits have not landed yet: the caller waits for them instead of asking
   * for a second purchase, and no cancel is recorded.
   */
  readonly onAbandon: (
    reason: PaidSendCancelReason,
    funding: { readonly organizationId?: string; readonly paid?: true },
  ) => void;
  /**
   * The person's own key or gateway could fund this send (CAN-7502): the
   * read decides `needs_provider`. Then no checkout opens; the draft goes
   * back to the composer and `onNeedsProvider` holds it for a provider
   * choice. Unset, every unfunded read opens checkout as before.
   */
  readonly needsProvider?: (funding: SendFundingRead) => boolean;
  readonly onNeedsProvider?: () => void;
}

export interface PendingSendFunding {
  readonly status: PendingSendFundingStatus;
}

/**
 * CAN-4769: a prompt saved before sign-in sends only once the account is
 * funded. Checks the balance, opens checkout when it is empty and the account
 * can buy, and re-checks once when checkout reports a purchase or closes.
 *
 * Provider choice (CAN-6860, CAN-7502): with the `providerApiKeys`
 * capability, a read that a key or gateway could fund (`needsProvider`)
 * hands the draft to the New Task funding gate's choose-provider hold
 * instead of opening checkout. Without it, this flow keeps its checkout.
 *
 * This is the existing handoff `autoSend`, deferred until funded. The CAN-4450
 * rule that a released hold never sends applies to queued rows after a 402 and
 * is unchanged.
 */
export function usePendingSendFunding({
  pending,
  surface = 'handoff',
  accountKey,
  workspaceLocalId,
  claim,
  onFunded,
  onAbandon,
  needsProvider,
  onNeedsProvider,
}: PendingSendFundingOptions): PendingSendFunding {
  const [status, setStatus] = useState<PendingSendFundingStatus>('idle');
  const [organizationId, setOrganizationId] = useState<string | undefined>();
  const mountedRef = useRef(false);
  const settledRef = useRef(false);
  const recheckStartedRef = useRef(false);
  const workspaceLocalIdRef = useRef(workspaceLocalId);
  const claimRef = useRef(claim);
  const onFundedRef = useRef(onFunded);
  const onAbandonRef = useRef(onAbandon);
  const surfaceRef = useRef(surface);
  const needsProviderRef = useRef(needsProvider);
  const onNeedsProviderRef = useRef(onNeedsProvider);
  const organizationIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    surfaceRef.current = surface;
    workspaceLocalIdRef.current = workspaceLocalId;
    claimRef.current = claim;
    onFundedRef.current = onFunded;
    onAbandonRef.current = onAbandon;
    needsProviderRef.current = needsProvider;
    onNeedsProviderRef.current = onNeedsProvider;
  });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const settleFunded = useCallback((claimed: boolean): void => {
    if (settledRef.current || !mountedRef.current) return;
    settledRef.current = true;
    setStatus('funded');
    // `claimed` is false only when funded at the first read: no checkout ran.
    recordPaidSendAction({
      name: 'paid_send:prompt_send',
      payload: claimed
        ? { surface: surfaceRef.current, trigger: 'checkout' }
        : { surface: surfaceRef.current },
    });
    onFundedRef.current({ claimed });
  }, []);

  const settleAbandoned = useCallback(
    (reason: PaidSendCancelReason, paid = false): void => {
      if (settledRef.current || !mountedRef.current) return;
      settledRef.current = true;
      setStatus('abandoned');
      // A paid checkout is not a cancel: the caller records the wait.
      if (!paid)
        recordPaidSendAction({
          name: 'paid_send:prompt_cancel',
          payload: { reason, surface: surfaceRef.current },
        });
      const organizationId = organizationIdRef.current;
      onAbandonRef.current(reason, {
        ...(organizationId === undefined ? {} : { organizationId }),
        ...(paid ? { paid: true } : {}),
      });
    },
    [],
  );

  useEffect(() => {
    if (!pending) return undefined;
    settledRef.current = false;
    recheckStartedRef.current = false;
    organizationIdRef.current = undefined;
    let current = true;
    void readSendFunding(workspaceLocalIdRef.current).then((funding) => {
      if (!current) return;
      recordPaidSendAction({
        name: 'paid_send:prompt_resume',
        payload: { is_funded: funding?.funded === true },
      });
      // Funded: the caller claims when the send flushes. Every other answer
      // claims the stored flag now, so a reload neither re-checks nor
      // reopens checkout. A check that never answers (this view unmounted)
      // leaves the send for the next mount.
      if (funding?.funded === true) {
        settleFunded(false);
      } else if (!claimRef.current()) {
        settleAbandoned('claimed_elsewhere');
      } else if (funding === null) {
        settleAbandoned('fetch_failed');
      } else if (
        needsProviderRef.current?.(funding) === true &&
        onNeedsProviderRef.current !== undefined
      ) {
        // Not a cancel: the send waits on a provider choice instead.
        settledRef.current = true;
        setStatus('choose-provider');
        onNeedsProviderRef.current();
      } else if (!funding.canPurchase) {
        organizationIdRef.current = funding.organizationId;
        settleAbandoned('cannot_purchase');
      } else {
        organizationIdRef.current = funding.organizationId;
        setOrganizationId(funding.organizationId);
        setStatus('checkout');
        recordPaidSendAction({ name: 'paid_send:checkout_start' });
      }
    });
    return () => {
      current = false;
    };
  }, [pending, settleAbandoned, settleFunded]);

  // `onComplete` and `onClose` can both fire for one purchase, in either
  // order: `TopUpSheet` closes a settled credits purchase BEFORE it reports
  // completion. One re-check serves both, so a funded account sends exactly
  // once and an unfunded one keeps its prompt.
  // A settled payment whose credits are delayed reports no completion, only
  // `onPaid`, so the unfunded recheck after it is a wait, not a closed sheet.
  const paidRef = useRef(false);
  const recheck = useCallback((): void => {
    if (recheckStartedRef.current || settledRef.current) return;
    recheckStartedRef.current = true;
    void readSendFunding(workspaceLocalIdRef.current).then((funding) => {
      if (funding === null) settleAbandoned('fetch_failed');
      else if (funding.funded) settleFunded(true);
      else settleAbandoned('checkout_closed', paidRef.current);
    });
  }, [settleAbandoned, settleFunded]);

  // The checkout opens in the shared purchase sheet, for the wallet the
  // balance check named, while this send waits on it. A different account or
  // wallet is a different checkout, and leaving this view closes it.
  const guestGate = useGuestGate();
  const checkoutAccountKey = accountKey ?? guestGate.accountKey;
  const { start } = useCreditsPurchase(
    organizationId === undefined
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId },
  );
  useEffect(() => {
    if (status !== 'checkout') return undefined;
    paidRef.current = false;
    const begun = start(
      { kind: 'top-up', reason: 'credits', source: 'banner' },
      {
        accountKey: checkoutAccountKey,
        onPaid: (): void => {
          paidRef.current = true;
        },
        onComplete: recheck,
        onClose: recheck,
      },
    );
    if (begun.mode !== 'inline') {
      // Nothing can open here: re-read once and hand the prompt back.
      recheck();
      return undefined;
    }
    return (): void => begun.checkout.close();
  }, [checkoutAccountKey, recheck, start, status]);

  // `checking` is derived rather than set from the effect: a pending send
  // that has not settled is being checked.
  return {
    status: pending && status === 'idle' ? 'checking' : status,
  };
}
