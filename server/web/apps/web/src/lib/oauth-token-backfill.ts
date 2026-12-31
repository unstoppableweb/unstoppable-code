import { decryptOAuthToken, setTokenUtil } from 'better-auth/oauth2';
import type { OAuthTokenContext } from './oauth-token-encryption';

export type OAuthTokenBackfillMode = 'encrypt' | 'decrypt';

export type StoredOAuthTokenFormat =
  | 'absent'
  | 'plaintext'
  | 'ciphertext'
  | 'unreadable';

export interface OAuthTokenRewritePlan {
  next: string | null;
  changed: boolean;
  unreadable: boolean;
  format: StoredOAuthTokenFormat;
}

export type StoredOAuthTokenShape = 'bare-hex' | 'envelope' | 'other';

export const OAUTH_TOKEN_BACKFILL_CONTEXT_INVALID =
  'OAUTH_TOKEN_BACKFILL_CONTEXT_INVALID';
export const OAUTH_TOKEN_BACKFILL_VERIFICATION_FAILED =
  'OAUTH_TOKEN_BACKFILL_VERIFICATION_FAILED';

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
