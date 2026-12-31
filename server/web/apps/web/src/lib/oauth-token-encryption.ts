import { decryptOAuthToken, setTokenUtil } from 'better-auth/oauth2';
import { loggerFor } from './logger';
import { getOAuthTokenStorageMode } from './oauth-token-storage-mode';

export type OAuthTokenContext = Parameters<typeof decryptOAuthToken>[1];

export interface OAuthTokenHookContext {
  context: OAuthTokenContext;
}

export type TokenPatch = {
  accessToken?: string | null;
  refreshToken?: string | null;
};

const TOKEN_FIELDS = ['accessToken', 'refreshToken'] as const;
type TokenField = (typeof TOKEN_FIELDS)[number];

const COMPATIBILITY_WRITE_FAILED = 'OAUTH_TOKEN_COMPATIBILITY_WRITE_FAILED';

const READ_CONTEXT_UNAVAILABLE = 'OAUTH_TOKEN_CONTEXT_UNAVAILABLE';
const READ_UNREADABLE = 'OAUTH_TOKEN_UNREADABLE';

const logger = loggerFor('oauth-token-encryption');

let contextResolver: (() => Promise<OAuthTokenContext>) | null = null;

export function setOAuthTokenContextResolver(
  resolver: () => Promise<OAuthTokenContext>,
): void {
  contextResolver = resolver;
}

export function isOAuthTokenEncryptionWriteEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return getOAuthTokenStorageMode(env) === 'encrypted';
}

async function resolveOAuthTokenContext(
  hookContext: OAuthTokenHookContext | null | undefined,
): Promise<OAuthTokenContext | null> {
  if (hookContext) return hookContext.context;
  if (!contextResolver) return null;
  try {
    return await contextResolver();
  } catch {
    return null;
  }
}

export async function readStoredOAuthToken(
  stored: string | null | undefined,
  hookContext: OAuthTokenHookContext | null | undefined,
): Promise<string | null> {
  if (!stored) return null;
  if (getOAuthTokenStorageMode() === 'legacy') return stored;
  const context = await resolveOAuthTokenContext(hookContext);
  if (!context) {
    logger.warn('Stored OAuth token could not be read', {
      code: READ_CONTEXT_UNAVAILABLE,
    });
    return null;
  }
  try {
    const token = await decryptOAuthToken(stored, context);
    return token || null;
  } catch {
    logger.warn('Stored OAuth token could not be read', {
      code: READ_UNREADABLE,
    });
    return null;
  }
}

function rejectCompatibilityWrite(
  field: TokenField,
  reason: 'context-unavailable' | 'undecipherable' | 'unencryptable',
): never {
  logger.error('OAuth token compatibility write rejected', {
    code: COMPATIBILITY_WRITE_FAILED,
    field,
    reason,
  });
  throw new Error(COMPATIBILITY_WRITE_FAILED);
}

export async function plaintextOAuthTokenWrite(
  data: TokenPatch,
  hookContext: OAuthTokenHookContext | null | undefined,
): Promise<{ data: TokenPatch } | undefined> {
  if (getOAuthTokenStorageMode() === 'legacy') return undefined;
  const encryptWrites = isOAuthTokenEncryptionWriteEnabled();

  const writesToken = TOKEN_FIELDS.some((field) => Boolean(data[field]));
  const context = writesToken
    ? await resolveOAuthTokenContext(hookContext)
    : null;

  const patch: TokenPatch = {};
  for (const field of TOKEN_FIELDS) {
    const value = data[field];
    if (value === undefined) continue;
    if (value === null || value === '') {
      if (!encryptWrites) patch[field] = value;
      continue;
    }
    if (!context) rejectCompatibilityWrite(field, 'context-unavailable');
    let plaintext: string;
    try {
      plaintext = await decryptOAuthToken(value, context);
    } catch {
      rejectCompatibilityWrite(field, 'undecipherable');
    }
    if (!encryptWrites) {
      patch[field] = plaintext;
    } else if (plaintext === value) {
      try {
        patch[field] = await setTokenUtil(plaintext, context);
      } catch {
        rejectCompatibilityWrite(field, 'unencryptable');
      }
    }
  }
  return Object.keys(patch).length === 0 ? undefined : { data: patch };
}
