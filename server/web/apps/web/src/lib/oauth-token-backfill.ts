import { decryptOAuthToken, setTokenUtil } from 'better-auth/oauth2';
import type { OAuthTokenContext } from './oauth-token-encryption';

/**
 * Per-value decision for the OAuth token storage backfill
 * (`apps/web/scripts/backfill-oauth-token-encryption.ts`).
 *
 * A stored access or refresh token is classified by decrypting it once with
 * Better Auth's own reader, never by its shape alone:
 * - `plaintext`: Better Auth's reader returns it unchanged.
 * - `ciphertext`: it decrypts to a different value with the configured keys.
 * - `unreadable`: decryption fails. This covers foreign or retired keys,
 *   corrupt envelopes, and hex-shaped plaintext that Better Auth's heuristic
 *   mistakes for ciphertext. The two cannot be told apart, so an unreadable
 *   value is never rewritten.
 *
 * Every rewrite is verified before it is returned: new ciphertext must decrypt
 * to the original, and new plaintext must read back as itself.
 */

export type OAuthTokenBackfillMode = 'encrypt' | 'decrypt';

export type StoredOAuthTokenFormat =
  | 'absent'
  | 'plaintext'
  | 'ciphertext'
  | 'unreadable';

export interface OAuthTokenRewritePlan {
  /** The value to store; equal to the input unless `changed`. */
  next: string | null;
  changed: boolean;
  unreadable: boolean;
  format: StoredOAuthTokenFormat;
}

/** Shapes Better Auth's reader would try to decrypt. Reporting only. */
export type StoredOAuthTokenShape = 'bare-hex' | 'envelope' | 'other';

/** Fixed error messages: never carry token material or the underlying cause. */
export const OAUTH_TOKEN_BACKFILL_CONTEXT_INVALID =
  'OAUTH_TOKEN_BACKFILL_CONTEXT_INVALID';
export const OAUTH_TOKEN_BACKFILL_VERIFICATION_FAILED =
  'OAUTH_TOKEN_BACKFILL_VERIFICATION_FAILED';

/**
 * A rewrite that could not be proven safe; the value must not be written.
 * `format` is the stored value's classification (never token material).
 */
export class OAuthTokenBackfillVerificationError extends Error {
  readonly format: StoredOAuthTokenFormat;

  constructor(format: StoredOAuthTokenFormat) {
    super(OAUTH_TOKEN_BACKFILL_VERIFICATION_FAILED);
    this.name = 'OAuthTokenBackfillVerificationError';
    this.format = format;
  }
}

const ENVELOPE_PREFIX = '$ba$';
const BARE_HEX = /^[0-9a-f]+$/i;

export function storedOAuthTokenShape(value: string): StoredOAuthTokenShape {
  if (value.startsWith(ENVELOPE_PREFIX)) return 'envelope';
  if (value.length % 2 === 0 && BARE_HEX.test(value)) return 'bare-hex';
  return 'other';
}

/** Better Auth's reader treats every value as plaintext when this is off. */
function assertEncryptingContext(context: OAuthTokenContext): void {
  if (context.options.account?.encryptOAuthTokens !== true) {
    throw new Error(OAUTH_TOKEN_BACKFILL_CONTEXT_INVALID);
  }
}

async function readsBackAs(
  stored: string,
  expected: string,
  context: OAuthTokenContext,
): Promise<boolean> {
  try {
    return (await decryptOAuthToken(stored, context)) === expected;
  } catch {
    return false;
  }
}

async function encryptVerified(
  plaintext: string,
  context: OAuthTokenContext,
): Promise<string> {
  let encrypted: string | null | undefined;
  try {
    encrypted = await setTokenUtil(plaintext, context);
  } catch {
    throw new OAuthTokenBackfillVerificationError('plaintext');
  }
  if (
    typeof encrypted !== 'string' ||
    encrypted === plaintext ||
    !(await readsBackAs(encrypted, plaintext, context))
  ) {
    throw new OAuthTokenBackfillVerificationError('plaintext');
  }
  return encrypted;
}

/**
 * Classifies one stored value by decrypting it once, without planning a
 * rewrite. Same context requirement as `planTokenRewrite`.
 */
export async function classifyStoredOAuthToken(
  value: string | null,
  context: OAuthTokenContext,
): Promise<StoredOAuthTokenFormat> {
  assertEncryptingContext(context);
  if (value === null || value === '') return 'absent';
  try {
    return (await decryptOAuthToken(value, context)) === value
      ? 'plaintext'
      : 'ciphertext';
  } catch {
    return 'unreadable';
  }
}

/**
 * Plans the stored value of one access or refresh token for `mode`.
 * Throws `OAuthTokenBackfillVerificationError` when the rewrite cannot be
 * verified, and a fixed context error when `context` does not have OAuth token
 * encryption on (it would otherwise classify every value as plaintext).
 */
export async function planTokenRewrite(
  value: string | null,
  mode: OAuthTokenBackfillMode,
  context: OAuthTokenContext,
): Promise<OAuthTokenRewritePlan> {
  assertEncryptingContext(context);
  if (value === null || value === '') {
    return { next: value, changed: false, unreadable: false, format: 'absent' };
  }

  let plaintext: string;
  try {
    plaintext = await decryptOAuthToken(value, context);
  } catch {
    return {
      next: value,
      changed: false,
      unreadable: true,
      format: 'unreadable',
    };
  }

  if (plaintext === value) {
    if (mode === 'decrypt') {
      return {
        next: value,
        changed: false,
        unreadable: false,
        format: 'plaintext',
      };
    }
    return {
      next: await encryptVerified(value, context),
      changed: true,
      unreadable: false,
      format: 'plaintext',
    };
  }

  if (mode === 'encrypt') {
    return {
      next: value,
      changed: false,
      unreadable: false,
      format: 'ciphertext',
    };
  }
  // Stored plaintext must read back as itself; a hex-shaped value would be
  // mistaken for ciphertext by every reader with token encryption on.
  if (!(await readsBackAs(plaintext, plaintext, context))) {
    throw new OAuthTokenBackfillVerificationError('ciphertext');
  }
  return {
    next: plaintext,
    changed: true,
    unreadable: false,
    format: 'ciphertext',
  };
}
