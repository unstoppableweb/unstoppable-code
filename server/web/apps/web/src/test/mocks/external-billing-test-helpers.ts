export const TEST_EXTERNAL_BILLING_KEY = 'test-external-billing-secret';

const BASE_URL = 'https://canopy.test/api/external/billing';

export function bearer(key: string = TEST_EXTERNAL_BILLING_KEY): string {
  return `Bearer ${key}`;
}

export function authHeaders(
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    authorization: bearer(),
    'content-type': 'application/json',
    ...(extra ?? {}),
  };
}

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

export function installExternalBillingKey(): void {
  let previous: string | undefined;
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
