import { decryptOAuthToken, setTokenUtil } from 'better-auth/oauth2';
import { loggerFor } from './logger';
import { getOAuthTokenStorageMode } from './oauth-token-storage-mode';

/**
 * OAuth token storage compatibility for Better Auth `account` rows.
 *
 * Legacy mode preserves plaintext tokens verbatim, without crypto hooks.
 * Explicit read-encrypted mode understands plaintext and Better Auth
 * ciphertext but keeps writes plaintext. Encrypted mode also writes
 * ciphertext. Opting into either migration mode requires the runbook gates.
 */

export type OAuthTokenContext = Parameters<typeof decryptOAuthToken>[1];

/** The part of Better Auth's database-hook context these helpers need. */
export interface OAuthTokenHookContext {
  context: OAuthTokenContext;
}

export type TokenPatch = {
  accessToken?: string | null;
  refreshToken?: string | null;
};

const TOKEN_FIELDS = ['accessToken', 'refreshToken'] as const;
type TokenField = (typeof TOKEN_FIELDS)[number];

/** Fixed error message; never carries token material or the underlying cause. */
const COMPATIBILITY_WRITE_FAILED = 'OAUTH_TOKEN_COMPATIBILITY_WRITE_FAILED';

/** Fixed diagnostic codes; log these instead of raw errors. */
const READ_CONTEXT_UNAVAILABLE = 'OAUTH_TOKEN_CONTEXT_UNAVAILABLE';
const READ_UNREADABLE = 'OAUTH_TOKEN_UNREADABLE';

const logger = loggerFor('oauth-token-encryption');

let contextResolver: (() => Promise<OAuthTokenContext>) | null = null;

/**
 * Registers the fallback context for writes and reads that Better Auth runs
 * outside an endpoint (its hooks then receive a null context). The hook's own
 * context always wins when present.
 */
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

/**
 * Tolerant reader for a stored access or refresh token. Returns the plaintext
 * token for either stored format, or null when the value is absent or cannot
 * be read. Failures log a fixed code only.
 */
export async function readStoredOAuthToken(
  stored: string | null | undefined,
  hookContext: OAuthTokenHookContext | null | undefined,
): Promise<string | null> {
  if (!stored) return null;
  // Plaintext may itself be hex-shaped or start with $ba$. Before migration,
  // its shape must never cause a decrypt attempt or require a crypto context.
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
  // Field and reason are fixed strings: no token material, no raw error.
  logger.error('OAuth token compatibility write rejected', {
    code: COMPATIBILITY_WRITE_FAILED,
    field,
    reason,
  });
  throw new Error(COMPATIBILITY_WRITE_FAILED);
}

/**
 * Strict token writer for Better Auth `account` create/update before-hooks.
 * Every nonempty token is decrypted first; a value that cannot be decrypted
 * (or, with encrypted writes, encrypted), or a missing context, throws a
 * fixed error instead of being persisted.
 *
 * - Legacy mode (default): leave the patch untouched, exactly as before migration.
 * - Read-encrypted mode: the patch stores every provided token as
 *   plaintext, so older readers keep working.
 * - Encrypted mode: Better Auth
 *   ciphertext is left unchanged (never encrypted twice). Plaintext that
 *   reached the hook without Better Auth encrypting it is encrypted with
 *   Better Auth's own token helper. (Since 1.7, `/link-social` with an ID
 *   token encrypts client-supplied tokens before this hook.)
 *
 * Null, empty and undefined fields never need a context. Compatibility mode
 * keeps null and empty values in the patch; encrypted mode leaves them out.
 */
export async function plaintextOAuthTokenWrite(
  data: TokenPatch,
  hookContext: OAuthTokenHookContext | null | undefined,
): Promise<{ data: TokenPatch } | undefined> {
  if (getOAuthTokenStorageMode() === 'legacy') return undefined;
  const encryptWrites = isOAuthTokenEncryptionWriteEnabled();

  // Resolve the context only when a nonempty token is written, so clearing a
  // token never depends on crypto configuration.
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
      // Not ciphertext: nothing encrypted this value before the hook.
      try {
        patch[field] = await setTokenUtil(plaintext, context);
      } catch {
        rejectCompatibilityWrite(field, 'unencryptable');
      }
    }
  }
  return Object.keys(patch).length === 0 ? undefined : { data: patch };
}
