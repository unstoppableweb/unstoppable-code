'use client';

import { useEffect, useState } from 'react';
import { MODEL_PICKER_AUTO_REASONS } from '@canopy/ui-shared';
import { fetchBackendUrl } from '@/lib/backend-api/base';

type AvailabilityState = 'loading' | 'available' | 'no-credits' | 'hidden';

let cached: Exclude<AvailabilityState, 'loading'> | null = null;
let cachedAt = 0;
let pending: Promise<Exclude<AvailabilityState, 'loading'>> | null = null;
const AVAILABILITY_TTL_MS = 30_000;

async function loadAvailability(): Promise<
  Exclude<AvailabilityState, 'loading'>
> {
  const response = await fetchBackendUrl('/cloud/model-routing-availability', {
    cache: 'no-store',
  });
  if (!response.ok) return 'hidden';
  const value = (await response.json()) as { state?: unknown };
  return value.state === 'available' || value.state === 'no-credits'
    ? value.state
    : 'hidden';
}

export interface BrowserModelRoutingAvailability {
  readonly offered: boolean;
  readonly unavailableReason?: string;
  /** Opens the fix for {@link unavailableReason} when the user can resolve it. */
  readonly unavailableAction?: () => void;
}

const BILLING_PATH = '/account/billing';

/**
 * Billing opens in a new tab so the chat and its draft stay put; the focus
 * refresh above re-reads availability when the user comes back.
 */
function openBillingInNewTab(): void {
  window.open(BILLING_PATH, '_blank', 'noopener');
}

/** Browser-user rollout and Jev-funding gate shared by cloud and Remote. */
export function useBrowserModelRoutingAvailability(
  supportedByExecutionHost: boolean,
): BrowserModelRoutingAvailability {
  const [state, setState] = useState<AvailabilityState>(
    () => cached ?? 'loading',
  );

  useEffect(() => {
    if (!supportedByExecutionHost) return;
    let mounted = true;
    const refresh = (force = false): void => {
      if (
        !force &&
        cached !== null &&
        Date.now() - cachedAt < AVAILABILITY_TTL_MS
      ) {
        setState(cached);
        return;
      }
      pending ??= loadAvailability()
        .catch(() => 'hidden' as const)
        .then((value) => {
          cached = value;
          cachedAt = Date.now();
          return value;
        })
        .finally(() => {
          pending = null;
        });
      void pending.then((value) => {
        if (mounted) setState(value);
      });
    };
    const onFocus = (): void => refresh(true);
    refresh();
    window.addEventListener('focus', onFocus);
    const interval = window.setInterval(
      () => refresh(true),
      AVAILABILITY_TTL_MS,
    );
    return () => {
      mounted = false;
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [supportedByExecutionHost]);

  if (!supportedByExecutionHost || state === 'hidden') {
    return { offered: false };
  }
  if (state === 'loading') {
    return {
      offered: true,
      unavailableReason: MODEL_PICKER_AUTO_REASONS.creditsLoading,
    };
  }
  if (state === 'no-credits') {
    return {
      offered: true,
      unavailableReason: MODEL_PICKER_AUTO_REASONS.noCredits,
      unavailableAction: openBillingInNewTab,
    };
  }
  return { offered: true };
}
