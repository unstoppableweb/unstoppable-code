import type { CreditsHandoffRequest } from '@canopy/app-core/client';
import type { CreditsPurchaseClient } from '@canopy/ui-app/credits';
import { noteAiCreditsPaymentHandoff } from '@/lib/aiCreditsSettingsCloseReread';

function changesBalance(request: CreditsHandoffRequest): boolean {
  return (
    request.intent.kind === 'top-up' ||
    (request.intent.kind === 'modal' && request.intent.modal === 'auto-top-up')
  );
}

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
