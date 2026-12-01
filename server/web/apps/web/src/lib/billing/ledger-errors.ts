// ---------------------------------------------------------------------------
// AI credit ledger service error (CAN-1025 / T10).
//
// A single typed error carrying an HTTP status code. The service throws this
// for the domain failures the ledger core can detect (unknown owner, invalid
// magnitude, fixed-op overdraft). The route-layer serializer that maps this to
// an HTTP response deliberately does NOT live here yet — it would be an unused
// export in T10 (fallow dead-code) and lands with the first consuming route.
// ---------------------------------------------------------------------------

export class LedgerServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'LedgerServiceError';
  }
}
