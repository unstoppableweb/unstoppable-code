// ---------------------------------------------------------------------------
// Billing idempotency header helpers (CAN-1541).
//
// Deliberately dependency-free: the request-level `Idempotency-Key` header read
// is shared by the admin credit-grant route and the external billing mutating
// routes, but `route-support.ts` also pulls in feature-flag + session-user
// dependencies. Keeping the header literal and reader here lets simple header
// reads (and their route-unit tests) avoid importing that heavier module and
// the better-auth ESM stack behind it. `route-support.ts` re-exports both for
// backward compatibility.
// ---------------------------------------------------------------------------

/**
 * The request-level idempotency header both the admin credit-grant route and the
 * external billing mutating routes read. Kept here (rather than duplicated per
 * route) so the literal lives in exactly one place (CAN-1541).
 */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * Read the optional `Idempotency-Key` request header. Returns `undefined` when
 * absent so a caller that supplies no key opts out of request-level idempotency
 * (the underlying ledger op stays idempotent on its own semantic key). Header
 * reads are unaffected by a prior `request.text()` body read.
 */
export function readIdempotencyKey(request: Request): string | undefined {
  return request.headers.get(IDEMPOTENCY_KEY_HEADER) ?? undefined;
}
