import { createHash, randomBytes } from 'node:crypto';
import type { AccountProxyConnection } from '@canopy/desktop-shared/types/account-proxy';
import {
  AccountProxyManagementError,
  requestAccountProxyManagement,
} from './management-client';

const CLIENT_KEYS_PATH = '/config/access/api-keys';

function readKeys(body: unknown): string[] {
  return Array.isArray(body)
    ? body.filter((value): value is string => typeof value === 'string')
    : [];
}

async function listClientKeys(
  connection: AccountProxyConnection,
  managementKey: string,
): Promise<string[]> {
  try {
    const response = await requestAccountProxyManagement({
      baseUrl: connection.url,
      managementKey,
      method: 'GET',
      path: CLIENT_KEYS_PATH,
    });
    return readKeys(response.body);
  } catch (error) {
    if (
      error instanceof AccountProxyManagementError &&
      error.code === 'management-disabled'
    ) {
      return [];
    }
    throw error;
  }
}

async function writeClientKeys(
  connection: AccountProxyConnection,
  managementKey: string,
  keys: readonly string[],
): Promise<void> {
  await requestAccountProxyManagement({
    baseUrl: connection.url,
    managementKey,
    method: 'PUT',
    path: CLIENT_KEYS_PATH,
    body: keys,
  });
}

export const ACCOUNT_PROXY_OPEN_SERVER_TOKEN = 'canopy-open-server';

export function accountProxyClientKeyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function generateAccountProxyClientKey(): string {
  return `canopy-${randomBytes(24).toString('hex')}`;
}

export class AccountProxyClientKeyCheckCancelled extends Error {
  constructor() {
    super('The account proxy client key check was cancelled.');
    this.name = 'AccountProxyClientKeyCheckCancelled';
  }
}

export async function ensureAccountProxyClientKey(
  connection: AccountProxyConnection,
  managementKey: string,
  storedKey: string | null,
  options: { readonly stillWanted: () => boolean },
): Promise<string | null> {
  const guard = (): void => {
    if (!options.stillWanted()) {
      throw new AccountProxyClientKeyCheckCancelled();
    }
  };
  guard();
  const keys = await listClientKeys(connection, managementKey);
  if (keys.length === 0) return null;
  if (storedKey && keys.includes(storedKey)) return storedKey;
  const key = generateAccountProxyClientKey();
  let current = keys;
  for (let attempt = 0; attempt < KEY_WRITE_ATTEMPTS; attempt += 1) {
    guard();
    await writeClientKeys(connection, managementKey, [...current, key]);
    guard();
    if (!(await listClientKeys(connection, managementKey)).includes(key)) {
      throw new AccountProxyManagementError('unexpected');
    }
    await delay(KEY_SETTLE_MS);
    guard();
    current = await listClientKeys(connection, managementKey);
    if (current.includes(key)) return key;
    if (current.length === 0) return null;
  }
  throw new AccountProxyManagementError('unexpected');
}

const KEY_WRITE_ATTEMPTS = 3;
const KEY_SETTLE_MS = 1_500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function revokeAccountProxyClientKey(
  connection: AccountProxyConnection,
  managementKey: string,
  key: string,
): Promise<void> {
  const keys = await listClientKeys(connection, managementKey);
  if (!keys.includes(key)) return;
  const remaining = keys.filter((candidate) => candidate !== key);
  if (remaining.length === 0) return;
  await writeClientKeys(connection, managementKey, remaining);
}
