import { createHash, randomBytes, randomUUID } from 'node:crypto';

export interface LocalAccountProxyKey {
  readonly kind: 'management' | 'client';
  readonly epoch: string;
  readonly fingerprint: string;
}

export interface LocalAccountProxyLaunchKeys {
  readonly epoch: string;
  readonly management: LocalAccountProxyKey;
  readonly client: LocalAccountProxyKey;
}

export interface MintedLocalAccountProxyKeys {
  readonly keys: LocalAccountProxyLaunchKeys;
  readonly managementKey: string;
  readonly clientKey: string;
}

const secrets = new WeakMap<LocalAccountProxyKey, string>();
const openEpochs = new Set<string>();

function fingerprintOf(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function keyOf(
  kind: LocalAccountProxyKey['kind'],
  epoch: string,
  value: string,
): LocalAccountProxyKey {
  const key = Object.freeze({ kind, epoch, fingerprint: fingerprintOf(value) });
  secrets.set(key, value);
  return key;
}

export function mintLocalAccountProxyLaunchKeys(): MintedLocalAccountProxyKeys {
  const epoch = randomUUID();
  const managementKey = `canopy-mk-${randomBytes(24).toString('hex')}`;
  const clientKey = `canopy-${randomBytes(24).toString('hex')}`;
  openEpochs.add(epoch);
  return {
    keys: Object.freeze({
      epoch,
      management: keyOf('management', epoch, managementKey),
      client: keyOf('client', epoch, clientKey),
    }),
    managementKey,
    clientKey,
  };
}

export function closeLocalAccountProxyLaunchKeys(
  keys: LocalAccountProxyLaunchKeys,
): void {
  openEpochs.delete(keys.epoch);
  secrets.delete(keys.management);
  secrets.delete(keys.client);
}

export function revealLocalAccountProxyKey(
  key: LocalAccountProxyKey,
): string | null {
  if (!openEpochs.has(key.epoch)) return null;
  return secrets.get(key) ?? null;
}
