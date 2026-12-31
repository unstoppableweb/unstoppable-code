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
  | 'choose-provider';

export interface PendingSendFundingOptions {
  readonly pending: boolean;
  readonly surface?: PaidSendSurface;
  readonly accountKey: string | undefined;
  readonly workspaceLocalId?: string;
  readonly claim: () => boolean;
  readonly onFunded: (funded: { readonly claimed: boolean }) => void;
  readonly onAbandon: (
    reason: PaidSendCancelReason,
    funding: { readonly organizationId?: string; readonly paid?: true },
  ) => void;
  readonly needsProvider?: (funding: SendFundingRead) => boolean;
  readonly onNeedsProvider?: () => void;
}

export interface PendingSendFunding {
  readonly status: PendingSendFundingStatus;
}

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
  if (!pending && status !== 'idle') setStatus('idle');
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
      settledRef.current = true;
    };
  }, [pending, settleAbandoned, settleFunded]);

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
      recheck();
      return undefined;
    }
    return (): void => begun.checkout.close();
  }, [checkoutAccountKey, recheck, start, status]);

  return {
    status: pending && status === 'idle' ? 'checking' : status,
  };
}
