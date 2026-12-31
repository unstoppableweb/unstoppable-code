import { mockControlHeaders } from '../mock-server/control-token.mjs';

export const DEFAULT_MOCK_BASE_URL = (
  process.env.CANOPY_E2E_MOCK_BASE_URL ?? 'http://127.0.0.1:4011'
).replace(/\/+$/, '');

const MOCK_CONTROL_PLANE_ATTEMPTS = 20;
const MOCK_CONTROL_PLANE_RETRY_MS = 250;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

export async function registerScenario(baseUrl, key, scenario) {
  const origin = (baseUrl ?? DEFAULT_MOCK_BASE_URL).replace(/\/+$/, '');
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('registerScenario requires a non-empty string key');
  }

  let lastError;
  for (let attempt = 1; attempt <= MOCK_CONTROL_PLANE_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(`${origin}/__mock/state`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...mockControlHeaders(),
        },
        body: JSON.stringify({ key, scenario }),
      });

      if (!response.ok) {
        throw new Error(
          `registerScenario: ${origin}/__mock/state responded ${response.status}: ${await response.text()}`,
        );
      }

      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt === MOCK_CONTROL_PLANE_ATTEMPTS) {
        break;
      }
      await sleep(MOCK_CONTROL_PLANE_RETRY_MS);
    }
  }

  throw new Error(
    `registerScenario: failed after ${MOCK_CONTROL_PLANE_ATTEMPTS} attempts: ${formatError(lastError)}`,
  );
}

export async function clearScenario(baseUrl, key) {
  const origin = (baseUrl ?? DEFAULT_MOCK_BASE_URL).replace(/\/+$/, '');
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('clearScenario requires a non-empty string key');
  }

  const url = `${origin}/__mock/state/${encodeURIComponent(key)}`;
  const options = {
    method: 'DELETE',
    headers: { connection: 'close', ...mockControlHeaders() },
    signal: AbortSignal.timeout(10_000),
  };
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    if (
      options.signal.aborted ||
      (error?.code !== 'ECONNRESET' && error?.cause?.code !== 'ECONNRESET')
    ) {
      throw error;
    }
    response = await fetch(url, options);
  }

  if (!response.ok) {
    throw new Error(
      `clearScenario: ${origin}/__mock/state/${encodeURIComponent(key)} responded ${response.status}: ${await response.text()}`,
    );
  }

  return response.json();
}

export async function getScenarioActivity(baseUrl, key, options = {}) {
  const origin = (baseUrl ?? DEFAULT_MOCK_BASE_URL).replace(/\/+$/, '');
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('getScenarioActivity requires a non-empty string key');
  }

  const response = await fetch(
    `${origin}/__mock/activity/${encodeURIComponent(key)}`,
    { signal: options.signal },
  );
  if (!response.ok) {
    throw new Error(
      `getScenarioActivity: ${origin}/__mock/activity/${encodeURIComponent(key)} responded ${response.status}: ${await response.text()}`,
    );
  }
  return response.json();
}

export async function resetScenarios(baseUrl) {
  const origin = (baseUrl ?? DEFAULT_MOCK_BASE_URL).replace(/\/+$/, '');
  const response = await fetch(`${origin}/__mock/reset`, {
    method: 'POST',
    headers: mockControlHeaders(),
  });

  if (!response.ok) {
    throw new Error(
      `resetScenarios: ${origin}/__mock/reset responded ${response.status}`,
    );
  }

  return response.json();
}
