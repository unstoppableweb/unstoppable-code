import { randomBytes } from 'node:crypto';
import { hashApiKey } from '@/lib/api-keys';

/**
 * Opaque hosted MCP credentials: a visible prefix plus 32 random bytes as
 * unpadded base64url (43 characters). Only the SHA-256 hex of the complete
 * value is stored. These are not `csk_` API keys or session tokens.
 */
export const CREDENTIAL_PREFIXES = {
  access_token: 'camcp_at_',
  refresh_token: 'camcp_rt_',
  authorization_code: 'camcp_ac_',
} as const;

export type CredentialKind = keyof typeof CREDENTIAL_PREFIXES;

const CREDENTIAL_RANDOM_BYTES = 32;
const CREDENTIAL_BODY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type MintedCredential = {
  /** The raw credential; return it once and never persist or log it. */
  value: string;
  /** Lowercase SHA-256 hex64 of `value`, the only stored form. */
  hash: string;
};

export function hashCredential(value: string): string {
  return hashApiKey(value);
}

export function mintCredential(kind: CredentialKind): MintedCredential {
  const value = `${CREDENTIAL_PREFIXES[kind]}${randomBytes(CREDENTIAL_RANDOM_BYTES).toString('base64url')}`;
  return { value, hash: hashCredential(value) };
}

/** The kind of a well-formed credential, or null for anything else. */
export function credentialKindOf(value: string): CredentialKind | null {
  for (const [kind, prefix] of Object.entries(CREDENTIAL_PREFIXES)) {
    if (
      value.startsWith(prefix) &&
      CREDENTIAL_BODY_PATTERN.test(value.slice(prefix.length)) &&
      isCredentialKind(kind)
    ) {
      return kind;
    }
  }
  return null;
}

export function isCredentialOfKind(
  value: string,
  kind: CredentialKind,
): boolean {
  return credentialKindOf(value) === kind;
}

function isCredentialKind(value: string): value is CredentialKind {
  return Object.hasOwn(CREDENTIAL_PREFIXES, value);
}
