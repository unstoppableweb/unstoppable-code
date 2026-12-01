// ---------------------------------------------------------------------------
// Shared request/auth helpers for the External Billing full-stack test suites
// (CAN-1543). `jest.setup.ts` deliberately does NOT set
// `AI_CREDITS_MANAGEMENT_API_KEY` (the reused external-billing secret), so each
// suite installs it around its lifecycle via `installExternalBillingKey()` and
// authenticates with `bearer()`.
// ---------------------------------------------------------------------------

export const TEST_EXTERNAL_BILLING_KEY = 'test-external-billing-secret';

const BASE_URL = 'https://canopy.test/api/external/billing';

/** A valid `Authorization: Bearer <key>` header value for the test secret. */
export function bearer(key: string = TEST_EXTERNAL_BILLING_KEY): string {
  return `Bearer ${key}`;
}

/** Authorized-request headers (Bearer + JSON content type). */
export function authHeaders(
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    authorization: bearer(),
    'content-type': 'application/json',
    ...(extra ?? {}),
  };
}

/** Build a GET request to `path`, optionally with `?email=` / other query. */
export function getRequest(
  path: string,
  query?: Record<string, string>,
  headers?: Record<string, string>,
): Request {
  const url = new URL(`${BASE_URL}/${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    url.searchParams.set(key, value);
  }
  return new Request(url, { method: 'GET', headers: headers ?? authHeaders() });
}

/** Build a POST request to `path` with a JSON body. */
export function postRequest(
  path: string,
  body: unknown,
  headers?: Record<string, string>,
): Request {
  return new Request(`${BASE_URL}/${path}`, {
    method: 'POST',
    headers: headers ?? authHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Install `AI_CREDITS_MANAGEMENT_API_KEY` for the lifetime of a suite. Env is
 * process-global, so the prior value is captured and restored in `afterAll`.
 * Call at the top level of a `describe`.
 */
export function installExternalBillingKey(): void {
  let previous: string | undefined;
  // Capture the pre-suite value exactly once. Capturing in `beforeEach` would
  // re-read the already-installed test key on every test after the first, so
  // `afterAll` would "restore" the test secret instead of the original value
  // and leak it into later test files sharing this worker process.
  beforeAll(() => {
    previous = process.env.AI_CREDITS_MANAGEMENT_API_KEY;
  });
  beforeEach(() => {
    process.env.AI_CREDITS_MANAGEMENT_API_KEY = TEST_EXTERNAL_BILLING_KEY;
  });
  afterAll(() => {
    if (previous === undefined) {
      delete process.env.AI_CREDITS_MANAGEMENT_API_KEY;
    } else {
      process.env.AI_CREDITS_MANAGEMENT_API_KEY = previous;
    }
  });
}
