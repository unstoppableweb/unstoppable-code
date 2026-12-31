import { createHash, randomBytes } from 'node:crypto';

export type CanopyApiKeyScope = 'llm-proxy' | 'mcp-proxy' | 'agent-actions';

function isCanopyApiKeyScope(scope: string): scope is CanopyApiKeyScope {
  return (
    scope === 'llm-proxy' || scope === 'mcp-proxy' || scope === 'agent-actions'
  );
}

export function parseApiKeyScopes(
  value: string | null,
): Set<CanopyApiKeyScope> | null {
  if (value === null) return null;
  return new Set(value.split(/\s+/).filter(isCanopyApiKeyScope));
}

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

export const CANOPY_API_KEY_PREFIX = 'csk_';

export function generateApiKey(): string {
  return `${CANOPY_API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
}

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
