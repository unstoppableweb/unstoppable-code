import type { CreditsHandoffRequest } from '@canopy/app-core/client';
import type { CreditsPurchaseClient } from '@canopy/ui-app/credits';
import { noteAiCreditsPaymentHandoff } from '@/lib/aiCreditsSettingsCloseReread';

/**
 * The hand-offs that can change the personal balance: a top-up, or the
 * automatic top-up settings. A payment-method change can't, so it is left
 * alone.
 */
function changesBalance(request: CreditsHandoffRequest): boolean {
  return (
    request.intent.kind === 'top-up' ||
    (request.intent.kind === 'modal' && request.intent.modal === 'auto-top-up')
  );
}

/**
 * Wraps the purchase client so a Buy credits or Manage automatic top-up
 * hand-off started in Settings re-reads AI Credits when Settings closes
 * (CAN-9362), and holds the account menu's balance as checking until then.
 * Noted as the hand-off starts, before the browser opens, so a close that
 * races the open still re-reads. Results, errors and availability pass
 * through unchanged; a client without a hand-off is returned as is.
 */
export function withAiCreditsRereadOnSettingsClose(
  client: CreditsPurchaseClient | null,
): CreditsPurchaseClient | null {
  const handoff = client?.creditsHandoff;
  if (client === null || handoff === undefined) return client;
  return {
    capabilities: client.capabilities,
    creditsHandoff: {
      availability: (request) => handoff.availability(request),
      open: (request) => {
        if (changesBalance(request)) noteAiCreditsPaymentHandoff();
        return handoff.open(request);
      },
    },
  };
}
