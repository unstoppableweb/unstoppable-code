export type CreditsPurchaseMode = 'inline' | 'handoff' | 'unavailable';

export function resolveCreditsPurchaseMode(input: {
  readonly inlineCheckout: boolean;
  readonly handoff: boolean | null;
}): CreditsPurchaseMode | null {
  if (input.inlineCheckout) return 'inline';
  if (input.handoff === null) return null;
  return input.handoff ? 'handoff' : 'unavailable';
}

export type CreditsHandoffOpenResult = 'settings' | 'web' | 'failed';

export type CreditsHandoffOpener<TRequest> = (
  request: TRequest,
) => Promise<CreditsHandoffOpenResult>;
