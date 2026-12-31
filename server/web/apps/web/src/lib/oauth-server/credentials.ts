import { randomBytes } from 'node:crypto';
import { hashApiKey } from '@/lib/api-keys';

export const CREDENTIAL_PREFIXES = {
  access_token: 'camcp_at_',
  refresh_token: 'camcp_rt_',
  authorization_code: 'camcp_ac_',
} as const;

export type CredentialKind = keyof typeof CREDENTIAL_PREFIXES;

const CREDENTIAL_RANDOM_BYTES = 32;
const CREDENTIAL_BODY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type MintedCredential = {
  value: string;
  hash: string;
};

export function hashCredential(value: string): string {
  return hashApiKey(value);
}

export function mintCredential(kind: CredentialKind): MintedCredential {
  const value = `${CREDENTIAL_PREFIXES[kind]}${randomBytes(CREDENTIAL_RANDOM_BYTES).toString('base64url')}`;
  return { value, hash: hashCredential(value) };
}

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
