'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { SendFundingShortfall } from '@/lib/cloud-client/send-funding';
import type { PaidSendSurface } from '@/lib/paid-send-telemetry';

export type SendFundingSlot = 'new-task' | `chat:${string}`;

export type SendFundingHoldStatus =
  | 'checkout'
  | 'closed'
  | 'failed'
  | 'waiting'
  | 'unavailable'
  | 'choose-provider'
  | 'own-key-limit';

export interface SendFundingHoldView {
  readonly surface: PaidSendSurface;
  readonly status: SendFundingHoldStatus;
  readonly organizationId?: string;
  readonly canPurchase: boolean;
  readonly shortfall: SendFundingShortfall | null;
  readonly ownKeyResetsAt?: string;
  readonly modelId: string | null;
  readonly buy: () => void;
  readonly checkAgain: () => void;
  readonly dismiss: () => void;
}

const holds = new Map<SendFundingSlot, SendFundingHoldView>();
const listeners = new Set<() => void>();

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
