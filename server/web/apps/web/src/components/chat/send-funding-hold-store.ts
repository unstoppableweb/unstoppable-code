'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { SendFundingShortfall } from '@/lib/cloud-client/send-funding';
import type { PaidSendSurface } from '@/lib/paid-send-telemetry';

/**
 * Where a held send's notice renders: the New Task composer, or one chat's.
 * The composer view that holds the send publishes here; the chat page's
 * notice slot reads it (CAN-7493).
 */
export type SendFundingSlot = 'new-task' | `chat:${string}`;

/**
 * - `checkout`: the inline checkout is open; the sheet is the call to action.
 * - `closed`: the checkout closed with no payment.
 * - `failed`: a read on the held send failed.
 * - `waiting`: paid, and the credits have not landed yet.
 * - `unavailable`: the viewer can't buy credits for this owner.
 * - `choose-provider`: 0 credits on a credits model, while the person's own
 *   key or gateway could fund the send (CAN-7502). No checkout opens.
 * - `own-key-limit`: a send on the person's own key or gateway past this
 *   month's compute allowance; only credits can pay now.
 */
export type SendFundingHoldStatus =
  | 'checkout'
  | 'closed'
  | 'failed'
  | 'waiting'
  | 'unavailable'
  | 'choose-provider'
  | 'own-key-limit';

/** What the notice needs to render one held send. */
export interface SendFundingHoldView {
  readonly surface: PaidSendSurface;
  readonly status: SendFundingHoldStatus;
  /** Set when the send bills an organization's pool. */
  readonly organizationId?: string;
  /** The viewer can buy credits for this owner. */
  readonly canPurchase: boolean;
  readonly shortfall: SendFundingShortfall | null;
  /** `own-key-limit`: when the allowance resets (ISO). */
  readonly ownKeyResetsAt?: string;
  /** The held send's model, for the provider list's "Stays on" line. */
  readonly modelId: string | null;
  /** Reopen the checkout for the held send. */
  readonly buy: () => void;
  /** Re-read funding; sends when funded. */
  readonly checkAgain: () => void;
  /** End the hold; the draft stays in the composer. */
  readonly dismiss: () => void;
}

const holds = new Map<SendFundingSlot, SendFundingHoldView>();
const listeners = new Set<() => void>();

/** Publish (or clear, with `null`) the held send for `slot`. */
export function publishSendFundingHold(
  slot: SendFundingSlot,
  view: SendFundingHoldView | null,
): void {
  if (view === null) {
    if (!holds.has(slot)) return;
    holds.delete(slot);
  } else holds.set(slot, view);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

const noHold = (): null => null;

/** The held send for `slot`, or `null`. */
export function useSendFundingHold(
  slot: SendFundingSlot | null,
): SendFundingHoldView | null {
  const read = useCallback(
    (): SendFundingHoldView | null =>
      slot === null ? null : (holds.get(slot) ?? null),
    [slot],
  );
  return useSyncExternalStore(subscribe, read, noHold);
}
