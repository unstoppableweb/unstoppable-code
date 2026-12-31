import type { AnyProviderSourceFacts, ProviderChoiceModel } from './types';

export function isOtherBillingSourceReady<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
>(sources: readonly AnyProviderSourceFacts<TModel>[]): boolean {
  return sources.some(
    (facts) =>
      facts.source !== 'credits' &&
      facts.unsupported === undefined &&
      facts.blockedReason === undefined &&
      facts.connection.kind === 'ready',
  );
}
