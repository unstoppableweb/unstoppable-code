/** The public Vercel AI Gateway, used when `AI_GATEWAY_BASE_URL` is unset. */
export const DEFAULT_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1';

/**
 * The AI gateway base URL (`AI_GATEWAY_BASE_URL`), without a trailing slash.
 * Shared by request forwarding and generation recovery, so both reach the
 * same gateway (CAN-7958).
 */
export function gatewayBaseUrl(): string {
  return (
    process.env.AI_GATEWAY_BASE_URL?.trim() || DEFAULT_GATEWAY_BASE_URL
  ).replace(/\/+$/, '');
}
