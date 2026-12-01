// ---------------------------------------------------------------------------
// Guest model resolution failure (CAN-3026).
//
// Deliberately its own leaf module rather than living in `model-catalog.ts`:
// route handlers need to `instanceof` this error, and `model-catalog` pulls in
// the AI-gateway catalog service and therefore the Prisma client. Importing the
// error from there would drag a database client into every route's module graph
// (and into every route test's mocking requirements) for the sake of a class
// with no behavior.
// ---------------------------------------------------------------------------

/**
 * No guest-allowed cloud model is available in this environment right now —
 * the guest default is absent from Core, inactive, or filtered out of the
 * caller's catalog projection.
 *
 * Callers map this to a 503. There is deliberately NO substitute: falling back
 * to the catalog default is `null` in an unseeded environment, and passing
 * `undefined` to Core means "use the persona default", i.e. any model at all —
 * which is exactly the hole the guest allowlist exists to close.
 */
export class GuestModelUnavailableError extends Error {
  constructor() {
    super('No guest-allowed cloud model is available.');
    this.name = 'GuestModelUnavailableError';
  }
}
