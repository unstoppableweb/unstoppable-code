import { Buffer } from 'node:buffer';
import type { IntegrationCredentialFamily } from './credential-module';
import {
  ACCOUNT_PROXY_KEYS_FAMILY_ROW,
  ACCOUNT_PROXY_KEYS_PURPOSE,
} from './families';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';

const INVALID_DOCUMENT = 'Invalid account proxy key document.';

export interface AccountProxyKeyRejectionRecord {
  readonly code: 'unauthorized' | 'blocked';
  readonly at: number;
}

export interface AccountProxyConnectionKeys {
  readonly managementKey: string;
  readonly clientKey: string | null;
  readonly keyRejection: AccountProxyKeyRejectionRecord | null;
}

export type AccountProxyKeysRefusal =
  | 'vault_locked'
  | 'vault_key_missing'
  | 'vault_unavailable'
  | 'not_copied'
  | 'out_of_date'
  | 'no_keys_for_connection';

export type AccountProxyKeysRead =
  | { readonly kind: 'available'; readonly keys: AccountProxyConnectionKeys }
  | { readonly kind: 'refused'; readonly reason: AccountProxyKeysRefusal };

export interface AccountProxyKeysReader {
  read(connectionId: string): Promise<AccountProxyKeysRead>;
}

export interface AccountProxyKeysVault {
  readonly family: IntegrationCredentialFamily;
  readonly reader: AccountProxyKeysReader;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isAccountProxyKeyRejection(
  value: unknown,
): value is AccountProxyKeyRejectionRecord {
  return (
    isRecord(value) &&
    (value.code === 'unauthorized' || value.code === 'blocked') &&
    typeof value.at === 'number' &&
    Number.isFinite(value.at)
  );
}

function connectionKeys(value: unknown): AccountProxyConnectionKeys {
  if (
    !isRecord(value) ||
    typeof value.managementKey !== 'string' ||
    value.managementKey === '' ||
    (value.clientKey !== null && typeof value.clientKey !== 'string') ||
    (value.keyRejection !== null &&
      !isAccountProxyKeyRejection(value.keyRejection))
  )
    throw new Error(INVALID_DOCUMENT);
  return {
    managementKey: value.managementKey,
    clientKey: value.clientKey,
    keyRejection: value.keyRejection && {
      code: value.keyRejection.code,
      at: value.keyRejection.at,
    },
  };
}

export function encodeAccountProxyKeys(
  records: ReadonlyMap<string, AccountProxyConnectionKeys>,
): string {
  return JSON.stringify({ version: 1, records: Object.fromEntries(records) });
}

export function decodeAccountProxyKeys(
  material: Uint8Array,
): ReadonlyMap<string, AccountProxyConnectionKeys> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString('utf8'));
  } catch {
    throw new Error(INVALID_DOCUMENT);
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.records))
    throw new Error(INVALID_DOCUMENT);
  return new Map(
    Object.entries(parsed.records).map(([id, value]) => [
      id,
      connectionKeys(value),
    ]),
  );
}

const denied: GitHubCredentialMutation = { kind: 'blocked', reason: 'denied' };

function refused(reason: AccountProxyKeysRefusal): AccountProxyKeysRead {
  return { kind: 'refused', reason };
}

export function createAccountProxyKeysVault(options: {
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}): AccountProxyKeysVault {
  const { authority } = options;
  return {
    family: {
      row: ACCOUNT_PROXY_KEYS_FAMILY_ROW,
      legacyGeneration: options.legacyGeneration,
      authority: {
        resolve: (purpose) => authority.resolve(purpose),
        clear: () => authority.clear(),
        set: () => Promise.resolve(denied),
        importIfAbsent: (input) => {
          try {
            decodeAccountProxyKeys(input.material);
          } catch {
            return Promise.resolve(denied);
          }
          return authority.importIfAbsent(input);
        },
      },
    },
    reader: {
      async read(connectionId): Promise<AccountProxyKeysRead> {
        const resolved = await authority.resolve(ACCOUNT_PROXY_KEYS_PURPOSE);
        if (resolved.kind === 'absent')
          return refused(
            resolved.reason === 'stale' ? 'out_of_date' : 'not_copied',
          );
        if (resolved.kind === 'blocked') {
          if (resolved.reason === 'locked') return refused('vault_locked');
          return refused(
            resolved.reason === 'key_missing'
              ? 'vault_key_missing'
              : 'vault_unavailable',
          );
        }
        try {
          const keys = decodeAccountProxyKeys(resolved.material).get(
            connectionId,
          );
          return keys
            ? { kind: 'available', keys }
            : refused('no_keys_for_connection');
        } catch {
          return refused('vault_unavailable');
        } finally {
          resolved.material.fill(0);
        }
      },
    },
  };
}
