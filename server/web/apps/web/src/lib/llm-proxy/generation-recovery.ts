import { isGatewayGenerationId } from './cost-extractor';
import { gatewayBaseUrl } from './gateway-base-url';

/** A server configuration reference, not the bearer value or a session key. */
export const GATEWAY_RECOVERY_CREDENTIAL_REF = 'AI_GATEWAY_API_KEY';

/**
 * The receipt's own metadata rules out a generation lookup, so no retry can
 * ever price it. Both conditions compare stored metadata against code
 * constants; configuration and network failures do not prove finality.
 */
export class GatewayGenerationUnrecoverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayGenerationUnrecoverableError';
  }
}

/** A gateway 404; the receipt's age determines whether to retry or write off. */
export class GatewayGenerationNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayGenerationNotFoundError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recover only the amount debited by Vercel, including surcharges but excluding
 * BYOK inference. The endpoint records usage asynchronously; callers decide
 * whether a 404 is final based on receipt age.
 * https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#look-up-a-generation
 */
export async function recoverGatewayGenerationCost(
  generationId: unknown,
  credentialRef: unknown,
): Promise<number> {
  if (!isGatewayGenerationId(generationId)) {
    throw new GatewayGenerationUnrecoverableError(
      'Gateway generation ID unavailable; usage remains unpriced',
    );
  }
  if (credentialRef !== GATEWAY_RECOVERY_CREDENTIAL_REF) {
    throw new GatewayGenerationUnrecoverableError(
      'Gateway recovery credential reference unavailable',
    );
  }
  const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) throw new Error('Gateway recovery credential unavailable');
  const url = new URL(`${gatewayBaseUrl()}/generation`);
  url.searchParams.set('id', generationId);
  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (response.status === 404) {
    throw new GatewayGenerationNotFoundError(
      'Gateway generation lookup failed (404)',
    );
  }
  if (!response.ok) {
    throw new Error(`Gateway generation lookup failed (${response.status})`);
  }
  const payload: unknown = await response.json();
  const data = isRecord(payload) ? payload['data'] : undefined;
  if (!isRecord(data) || data['id'] !== generationId) {
    throw new Error('Gateway generation lookup identity mismatch');
  }
  const rawCost = data['total_cost'] ?? data['gateway_cost'];
  const cost =
    typeof rawCost === 'number'
      ? rawCost
      : typeof rawCost === 'string' && rawCost.trim() !== ''
        ? Number(rawCost)
        : NaN;
  if (!Number.isFinite(cost) || cost < 0) {
    throw new Error('Gateway generation lookup has no authoritative cost');
  }
  return cost;
}
