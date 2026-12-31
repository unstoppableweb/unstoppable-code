import { isRecord } from './type-guards';

export function getMockLlmOrigin(): string | null {
  if (__CANOPY_E2E__) {
    const baseUrl = process.env.CANOPY_MOCK_LLM_BASE_URL?.trim();
    return baseUrl ? baseUrl.replace(/\/+$/, '') : null;
  }
  return null;
}

export function getMockApiKey(): string {
  if (__CANOPY_E2E__) {
    return process.env.CANOPY_MOCK_API_KEY ?? 'mock';
  }
  return 'mock';
}

export function getE2eExternalOpenCaptureUrl(): string | null {
  if (__CANOPY_E2E__) {
    const captureUrl = process.env.CANOPY_E2E_EXTERNAL_OPEN_CAPTURE_URL?.trim();
    return captureUrl || null;
  }
  return null;
}

export async function fetchMockControlPlaneRecord(
  origin: string,
  path: string,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${origin}${path}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${getMockApiKey()}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Mock control plane ${path} responded ${response.status}`);
  }
  const payload: unknown = JSON.parse(await response.text());
  if (!isRecord(payload)) {
    throw new Error(
      `Mock control plane ${path} returned a non-record payload.`,
    );
  }
  return payload;
}
