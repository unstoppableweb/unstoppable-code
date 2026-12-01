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

/** Which modal a billing page opens on arrival. */
export type BillingIntentTarget =
  | { readonly kind: 'top-up'; readonly intent: BillingTopUpIntent }
  | { readonly kind: 'payment-method'; readonly requestId: string }
  | { readonly kind: 'auto-top-up'; readonly requestId: string };

export interface TakenBillingIntents {
  /** The modal to open, or `null` for none, a malformed, or a conflicting intent. */
  readonly target: BillingIntentTarget | null;
  /** The URL without any intent the link claimed, or `null` when it claimed none. */
  readonly strippedUrl: string | null;
}

/**
 * Read both billing intents out of a URL and decide which modal, if any, the
 * page opens. Each intent strips only its own parameters, and both are
 * stripped whenever the link claims them, valid or not:
 *
 * - `topUp` alone opens the top-up form exactly as `takeBillingTopUpIntent`
 *   reads it.
 * - `paymentModal` alone opens that modal.
 * - Both present conflict: nothing opens.
 * - A viewer who may not manage this wallet's billing opens nothing.
 */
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
  // Read the modal intent from the original URL so a conflicting `topUp`
  // still rejects it; strip its parameters from what the top-up left.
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
  // A retired `subscription` intent (sent by shipped builds) parses as no
  // intent: its parameters are stripped and the billing page loads as usual.
  if (intent === null) return { target: null, strippedUrl };
  return {
    target: { kind: intent.modal, requestId: intent.requestId },
    strippedUrl,
  };
}

const CONSUMED_REQUEST_KEY_PREFIX = 'canopy:billing-payment-intent:consumed:';
/** Fallback when session storage is unavailable (private mode, sandboxed frames). */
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
  } catch {
    // The in-memory set still guards this page lifetime.
  }
}

export interface UseBillingIntentControllerOptions {
  /** Whether this page consumes billing intents at all. */
  readonly enabled: boolean;
  /** The signed-in viewer, or `null` while the session loads. */
  readonly viewerId: string | null;
  /**
   * The wallet this page renders, or `null` until it is resolved. Always
   * explicit: an intent never picks an organization by itself.
   */
  readonly owner: SettingsPaymentOwner | null;
  /** Whether the viewer may manage this wallet's billing; `null` while unknown. */
  readonly canManageBilling: boolean | null;
  /** Whether the data the target modals need (wallet, card, plans) has loaded. */
  readonly dataReady: boolean;
}

export interface BillingIntentController {
  /** The modal to open, or `null`. Stable until {@link dismiss}. */
  readonly target: BillingIntentTarget | null;
  /** Close the intent's modal; it never reopens on this page. */
  readonly dismiss: () => void;
}

/**
 * The single arbiter of the top-up and payment modal intents a billing page
 * was opened with.
 *
 * It waits until the viewer, the explicit wallet owner, the viewer's billing
 * authority, and the required data are all known, then reads the address bar
 * once, strips only the intent parameters with a history replacement, and
 * selects at most one modal. A reload, a re-render, or back navigation never
 * reopens it: the parameters are gone, and a modal intent's request id is
 * remembered for the tab session.
 *
 * Selecting a modal never submits a financial mutation; each modal keeps its
 * own explicit confirmation.
 */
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
    // Reading the address bar is the external-system read effects are for,
    // and it is one-shot: the parameters are gone once it has run.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTarget(next);
  }, [ready, canManageBilling]);

  const dismiss = useCallback((): void => {
    setTarget(null);
  }, []);

  return { target, dismiss };
}
