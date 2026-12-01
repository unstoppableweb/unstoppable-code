import { createHash, randomBytes } from 'node:crypto';

export type CanopyApiKeyScope = 'llm-proxy' | 'mcp-proxy' | 'agent-actions';

function isCanopyApiKeyScope(scope: string): scope is CanopyApiKeyScope {
  return (
    scope === 'llm-proxy' || scope === 'mcp-proxy' || scope === 'agent-actions'
  );
}

/** Null preserves legacy full access; empty/unknown sets grant nothing. */
export function parseApiKeyScopes(
  value: string | null,
): Set<CanopyApiKeyScope> | null {
  if (value === null) return null;
  return new Set(value.split(/\s+/).filter(isCanopyApiKeyScope));
}

/**
 * Provenance of a user API key as exposed across the API boundary.
 *
 * - `MANUAL`: created by a user through the API-keys UI.
 * - `OAUTH_DESKTOP`: minted by the desktop OAuth-style authorization-code flow.
 * - `GUEST`: minted for a guest (anonymous) desktop session by the guest-mint
 *   flow. Kept distinct from `OAUTH_DESKTOP` so guest keys are auditable and
 *   revocable separately.
 * - `SERVICE_ACCOUNT`: minted by a human admin for an API-only service
 *   account.
 * - `COWORK_SESSION`: short-lived, scoped credential minted for one
 *   agentic-core cowork session (LLM proxy, MCP proxy, and agent actions).
 */
export type UserApiKeySource =
  | 'MANUAL'
  | 'OAUTH_DESKTOP'
  | 'GUEST'
  | 'SERVICE_ACCOUNT'
  | 'COWORK_SESSION';

export interface UserApiKeyListItem {
  id: string;
  name: string;
  source: UserApiKeySource;
  createdIp: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface UserApiKeyCreateResponse {
  userApiKey: UserApiKeyListItem;
  token: string;
}

/**
 * The prefix every `UserApiKey` token carries. Every mint of that table goes
 * through {@link generateApiKey}, so a bearer without this prefix cannot hash
 * to a stored `tokenHash`.
 *
 * One mint per {@link UserApiKeySource}, and the list is the thing a new mint
 * has to join — check it before adding a sixth:
 *
 * - `MANUAL` — `api-key-service`
 * - `OAUTH_DESKTOP` — `desktop-oauth-service`
 * - `GUEST` — `guest-auth-service`
 * - `SERVICE_ACCOUNT` — `admin/service-accounts-service`
 * - `COWORK_SESSION` — `billing/external/session-tokens`
 *
 * {@link generateApiKey} also backs secrets that are NOT `UserApiKey` rows —
 * `guest-auth-service`'s `mintGuestLinkTicket` writes a `GuestLinkTicket` —
 * so the list above tracks the TABLE, not every caller of the generator.
 */
export const CANOPY_API_KEY_PREFIX = 'csk_';

export function generateApiKey(): string {
  return `${CANOPY_API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/**
 * The single parser for an `Authorization: Bearer <token>` header. Lives here
 * rather than beside its first consumer so callers that only need to know
 * WHICH KIND of credential was presented ({@link hasCanopyApiKeyBearer}) share
 * one implementation with the caller that resolves it — a second, subtly
 * different header parse is exactly how the two would drift.
 */
export function getBearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization');

  if (!authorization) {
    return null;
  }

  const [scheme, token, ...rest] = authorization.trim().split(/\s+/);

  if (scheme.toLowerCase() !== 'bearer' || !token || rest.length > 0) {
    return null;
  }

  return token;
}

/**
 * Whether the caller presented something that could BE an API key. False for a
 * session bearer and for no bearer at all, both of which authenticate through
 * a different door.
 */
export function hasCanopyApiKeyBearer(request: Request): boolean {
  const token = getBearerToken(request);
  return token !== null && token.startsWith(CANOPY_API_KEY_PREFIX);
}

export function hashApiKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function toUserApiKeyListItem(userApiKey: {
  externalId: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  source?: UserApiKeySource | null;
  createdIp?: string | null;
}): UserApiKeyListItem {
  return {
    id: userApiKey.externalId,
    name: userApiKey.name,
    source: userApiKey.source ?? 'MANUAL',
    createdIp: userApiKey.createdIp ?? null,
    createdAt: userApiKey.createdAt.toISOString(),
    lastUsedAt: userApiKey.lastUsedAt?.toISOString() ?? null,
  };
}
