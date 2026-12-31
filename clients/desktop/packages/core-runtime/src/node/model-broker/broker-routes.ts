export const LOOPBACK_BROKER_AUTH_TOKEN = 'canopy-loopback-broker';

export const LOOPBACK_BROKER_SECRET_HEADER = 'x-canopy-broker-secret';
export const LOOPBACK_BROKER_SECRET_ENV = 'CANOPY_MODEL_BROKER_SECRET';

export const CLAUDE_BROKER_FORWARD_HEADERS = [
  'anthropic-beta',
  'anthropic-version',
  'user-agent',
  'x-stainless-arch',
  'x-stainless-lang',
  'x-stainless-os',
  'x-stainless-package-version',
  'x-stainless-retry-count',
  'x-stainless-runtime',
  'x-stainless-runtime-version',
  'x-stainless-timeout',
] as const;
export const CLAUDE_SIGN_IN_FORWARD_HEADERS = [
  ...CLAUDE_BROKER_FORWARD_HEADERS,
  'anthropic-dangerous-direct-browser-access',
  'x-app',
  'x-claude-code-session-id',
] as const;
export const CLAUDE_BROKER_ALLOWED_PATHS = [
  '/v1/messages',
  '/v1/messages/count_tokens',
] as const;
export const CLAUDE_BROKER_ALLOWED_QUERIES = ['beta=true'] as const;
export const CODEX_BROKER_ALLOWED_PATHS = ['/responses'] as const;

export function buildAiCreditsProxyBaseUrl(
  cloudBaseUrl: string,
  harness: 'claude' | 'codex',
): string {
  const base = cloudBaseUrl.replace(/\/+$/, '');
  return harness === 'claude'
    ? `${base}/api/v1/llm-proxy/anthropic`
    : `${base}/api/v1/llm-proxy/openai/responses`;
}
