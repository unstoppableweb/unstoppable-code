'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BILLING_PAYMENT_MODAL_PARAM,
  type BillingTopUpIntent,
  type SettingsPaymentOwner,
} from '@canopy/protocol/billing';
import { takeBillingPaymentModalIntent } from '@/components/billing/use-billing-payment-intent';
import { takeBillingTopUpIntent } from '@/components/billing/use-billing-top-up-intent';

const TOP_UP_PARAM = 'topUp';

export type BillingIntentTarget =
  | { readonly kind: 'top-up'; readonly intent: BillingTopUpIntent }
  | { readonly kind: 'payment-method'; readonly requestId: string }
  | { readonly kind: 'auto-top-up'; readonly requestId: string };

export interface TakenBillingIntents {
  readonly target: BillingIntentTarget | null;
  readonly strippedUrl: string | null;
}

export function takeBillingIntents(
  href: string,
  { canManageBilling }: { readonly canManageBilling: boolean },
): TakenBillingIntents {
  const url = new URL(href);
  const claimsTopUp = url.searchParams.has(TOP_UP_PARAM);
  const claimsModal = url.searchParams.has(BILLING_PAYMENT_MODAL_PARAM);
  if (!claimsTopUp && !claimsModal) return { target: null, strippedUrl: null };

  const topUp = takeBillingTopUpIntent(url.href);
  const afterTopUp =
    topUp.strippedUrl === null
      ? url.href
      : new URL(topUp.strippedUrl, url.href).href;
  const modal = takeBillingPaymentModalIntent(url.href);
  const strippedUrl =
    takeBillingPaymentModalIntent(afterTopUp).strippedUrl ?? topUp.strippedUrl;

  if (!canManageBilling || (claimsTopUp && claimsModal)) {
    return { target: null, strippedUrl };
  }
  if (topUp.intent !== null) {
    return { target: { kind: 'top-up', intent: topUp.intent }, strippedUrl };
  }
  const intent = modal.intent;
  if (intent === null) return { target: null, strippedUrl };
  return {
    target: { kind: intent.modal, requestId: intent.requestId },
    strippedUrl,
  };
}

const CONSUMED_REQUEST_KEY_PREFIX = 'canopy:billing-payment-intent:consumed:';
const consumedRequestIds = new Set<string>();

function wasRequestConsumed(requestId: string): boolean {
  if (consumedRequestIds.has(requestId)) return true;
  try {
    return (
      window.sessionStorage.getItem(
        `${CONSUMED_REQUEST_KEY_PREFIX}${requestId}`,
      ) !== null
    );
  } catch {
    return false;
  }
}

function markRequestConsumed(requestId: string): void {
  consumedRequestIds.add(requestId);
  try {
    window.sessionStorage.setItem(
      `${CONSUMED_REQUEST_KEY_PREFIX}${requestId}`,
      '1',
    );
  } catch {}
}

export interface UseBillingIntentControllerOptions {
  readonly enabled: boolean;
  readonly viewerId: string | null;
  readonly owner: SettingsPaymentOwner | null;
  readonly canManageBilling: boolean | null;
  readonly dataReady: boolean;
}

export interface BillingIntentController {
  readonly target: BillingIntentTarget | null;
  readonly dismiss: () => void;
}

export function useBillingIntentController({
  enabled,
  viewerId,
  owner,
  canManageBilling,
  dataReady,
}: UseBillingIntentControllerOptions): BillingIntentController {
  const [target, setTarget] = useState<BillingIntentTarget | null>(null);
  const consumedRef = useRef(false);
  const ready =
    enabled &&
    viewerId !== null &&
    owner !== null &&
    canManageBilling !== null &&
    dataReady;

  useEffect(() => {
    if (!ready || canManageBilling === null || consumedRef.current) return;
    consumedRef.current = true;
    const taken = takeBillingIntents(window.location.href, {
      canManageBilling,
    });
    if (taken.strippedUrl !== null) {
      window.history.replaceState(window.history.state, '', taken.strippedUrl);
    }
    const next = taken.target;
    if (next === null) return;
    if (next.kind !== 'top-up') {
      if (wasRequestConsumed(next.requestId)) return;
      markRequestConsumed(next.requestId);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTarget(next);
  }, [ready, canManageBilling]);

  const dismiss = useCallback((): void => {
    setTarget(null);
  }, []);

  return { target, dismiss };
}
