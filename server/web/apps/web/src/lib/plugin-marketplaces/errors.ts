export class MarketplaceTransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MarketplaceTransportError';
  }
}

export function isMarketplaceTransportError(
  error: unknown,
): error is MarketplaceTransportError {
  return error instanceof MarketplaceTransportError;
}
