import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  DEVICE_KINDS,
  DEVICE_PLATFORMS,
  deviceKindOrDefault,
  isDeviceId,
} from '@canopy/protocol/device-relay';
import { writeFileAtomically } from '../lib/atomic-file';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { BRAND } from '@canopy/brand/current';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';
import {
  formatRemoteControlDeviceIdRecord,
  MIGRATION_RELEASE_FLAVORS,
} from '@canopy/core-runtime/node/vault';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import {
  getSecureStorageFailure,
  type SecretStoragePolicy,
} from '../lib/secure-storage-policy';
import {
  exportDeviceKeyPair,
  generateDeviceKeyPair,
  importDeviceKeyPair,
  publicKeyMatchesDeviceId,
  type DeviceKeyPair,
} from './crypto/device-key';
import { WINDOWS_DEVICE_KEY_SEED_SENDER } from './windows-device-key-seed-sender';

const PairedDeviceSchema = z
  .object({
    deviceId: z.string().refine(isDeviceId),
    name: z.string().min(1).max(120),
    platform: z.enum(DEVICE_PLATFORMS),
    kind: z.enum(DEVICE_KINDS).optional(),
    publicKey: z.string().min(1),
    pairedAt: z.string().min(1),
  })
  .refine((device) =>
    publicKeyMatchesDeviceId(device.publicKey, device.deviceId),
  );

export type PairedDevice = z.infer<typeof PairedDeviceSchema>;

const RemoteControlFileSchema = z.object({
  version: z.literal(1),
  allowIncoming: z.boolean(),
  allowRemoteUpdates: z.boolean().optional(),
  inventorySyncEnabled: z.boolean().optional(),
  inventoryDeletePendingForUserIds: z.array(z.string().min(1)).optional(),
  inventoryAccountKeyForms: z
    .array(z.array(z.string().min(1)).min(1))
    .optional(),
  inventoryLastSignedInAccount: z.string().min(1).optional(),
  pairedHosts: z.array(PairedDeviceSchema),
  pairedControllers: z.array(PairedDeviceSchema),
  migratedOptIn: z.boolean().optional(),
});

export type RemoteControlFile = z.infer<typeof RemoteControlFileSchema>;

const EMPTY_FILE: RemoteControlFile = {
  version: 1,
  allowIncoming: false,
  pairedHosts: [],
  pairedControllers: [],
};

const IDENTITY_ENCRYPTED_PREFIX = 'safe-storage:';
const IDENTITY_PLAIN_PREFIX = 'pkcs8:';

export class RemoteIdentityUnavailableError extends Error {
  readonly secureStorageFailure: SecureStorageFailure | undefined;

  constructor(error?: unknown) {
    super(
      "This computer's remote-control key could not be read. Unlock the system keychain and try again.",
    );
    this.name = 'RemoteIdentityUnavailableError';
    this.secureStorageFailure = getSecureStorageFailure(error) ?? undefined;
  }
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isKnownDevice(
  devices: readonly PairedDevice[],
  device: PairedDevice,
): boolean {
  return devices.some(
    (known) =>
      known.deviceId === device.deviceId &&
      known.publicKey === device.publicKey,
  );
}

function withoutNewControllerGrant(
  previous: readonly PairedDevice[],
  device: PairedDevice,
): PairedDevice | null {
  const known = previous.find(
    (entry) =>
      entry.deviceId === device.deviceId &&
      entry.publicKey === device.publicKey,
  );
  if (!known) return null;
  const before = deviceKindOrDefault(known);
  const after = deviceKindOrDefault(device);
  return before === after || before === 'desktop' ? device : known;
}

function withoutNewGrants(
  next: RemoteControlFile,
  previous: RemoteControlFile,
): RemoteControlFile {
  return {
    ...next,
    allowIncoming: next.allowIncoming && previous.allowIncoming,
    ...(next.allowRemoteUpdates === undefined
      ? {}
      : {
          allowRemoteUpdates:
            next.allowRemoteUpdates && previous.allowRemoteUpdates === true,
        }),
    pairedHosts: next.pairedHosts.filter((device) =>
      isKnownDevice(previous.pairedHosts, device),
    ),
    pairedControllers: next.pairedControllers.flatMap((device) => {
      const allowed = withoutNewControllerGrant(
        previous.pairedControllers,
        device,
      );
      return allowed ? [allowed] : [];
    }),
  };
}

function migratingBuild(): boolean {
  try {
    return MIGRATION_RELEASE_FLAVORS.includes(
      compiledBuildIdentity(BRAND.id).build,
    );
  } catch {
    return false;
  }
}

export const WINDOWS_DEVICE_KEY_SEED = Object.freeze({
  enabled:
    hostOperatingSystem() === 'win32' &&
    WINDOWS_DEVICE_KEY_SEED_SENDER &&
    migratingBuild(),
});

export const REMOTE_CONTROL_DEVICE_ID_RECORD = Object.freeze({
  enabled:
    (hostOperatingSystem() === 'darwin' && migratingBuild()) ||
    WINDOWS_DEVICE_KEY_SEED.enabled,
});

export interface RemoteAccessStoreOptions {
  settingsPath: string;
  identityPath: string;
  secretStorage: SecretStoragePolicy;
  deviceIdRecord?: { readonly enabled: boolean; readonly path: string };
  onIdentityWritten?: () => void;
}

export class RemoteAccessStore {
  private cache: RemoteControlFile | null = null;
  private identityCache: DeviceKeyPair | null = null;
  private identityLoad: Promise<DeviceKeyPair> | null = null;
  private settingsLoad: Promise<RemoteControlFile> | null = null;
  private updateChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: RemoteAccessStoreOptions) {}

  peek(): RemoteControlFile | null {
    return this.cache;
  }

  hasPairedController(deviceId: string): boolean | undefined {
    if (!this.cache || this.cache === EMPTY_FILE) return undefined;
    return this.cache.pairedControllers.some(
      (record) => record.deviceId === deviceId,
    );
  }

  read(): Promise<RemoteControlFile> {
    if (this.cache) return Promise.resolve(this.cache);
    this.settingsLoad ??= this.loadSettings().finally(() => {
      this.settingsLoad = null;
    });
    return this.settingsLoad;
  }

  private async loadSettings(): Promise<RemoteControlFile> {
    let parsed: RemoteControlFile = EMPTY_FILE;
    try {
      const raw: unknown = JSON.parse(
        await readFile(this.options.settingsPath, 'utf8'),
      );
      const result = RemoteControlFileSchema.safeParse(raw);
      if (result.success) parsed = result.data;
    } catch {}
    this.cache ??= parsed;
    return this.cache;
  }

  update(
    mutate: (current: RemoteControlFile) => RemoteControlFile,
  ): Promise<RemoteControlFile> {
    const run = this.updateChain.then(async () => {
      const previous = await this.read();
      const validated = RemoteControlFileSchema.parse(mutate(previous));
      this.cache = withoutNewGrants(validated, previous);
      await mkdir(dirname(this.options.settingsPath), { recursive: true });
      await writeFileAtomically(
        this.options.settingsPath,
        `${JSON.stringify(validated, null, 2)}\n`,
        { mode: 0o600 },
      );
      this.cache = validated;
      return validated;
    });
    this.updateChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  whenIdle(): Promise<void> {
    return this.updateChain;
  }

  async identity(): Promise<DeviceKeyPair> {
    if (this.identityCache) return this.identityCache;
    this.identityLoad ??= this.loadIdentity().finally(() => {
      this.identityLoad = null;
    });
    return this.identityLoad;
  }

  async savedIdentity(): Promise<DeviceKeyPair | null> {
    if (this.identityCache) return this.identityCache;
    const text = await this.readIdentityFile();
    return text === null ? null : this.parseIdentity(text);
  }

  private async loadIdentity(): Promise<DeviceKeyPair> {
    const text = await this.readIdentityFile();
    const keyPair =
      text === null ? await this.createIdentity() : this.parseIdentity(text);
    this.identityCache = keyPair;
    if (text !== null && (await this.recordDeviceId(keyPair)))
      this.identityWritten();
    return keyPair;
  }

  private readIdentityFile(): Promise<string | null> {
    return readIdentityFile(this.options.identityPath);
  }

  private async createIdentity(): Promise<DeviceKeyPair> {
    const created = generateDeviceKeyPair();
    await this.writeIdentity(created);
    return created;
  }

  private parseIdentity(text: string): DeviceKeyPair {
    return parseIdentity(this.options.secretStorage, text);
  }

  private async writeIdentity(keyPair: DeviceKeyPair): Promise<void> {
    const pkcs8 = exportDeviceKeyPair(keyPair).toString('base64');
    const platform = hostOperatingSystem();
    let contents: string;
    if (platform === 'darwin' || platform === 'win32') {
      contents = this.options.secretStorage.nativeEncryptionAvailable()
        ? `${IDENTITY_ENCRYPTED_PREFIX}${this.options.secretStorage.encrypt(pkcs8).toString('base64')}`
        : `${IDENTITY_PLAIN_PREFIX}${pkcs8}`;
    } else {
      contents = `${IDENTITY_ENCRYPTED_PREFIX}${this.options.secretStorage.encrypt(pkcs8).toString('base64')}`;
    }
    await mkdir(dirname(this.options.identityPath), { recursive: true });
    if (contents.startsWith(IDENTITY_ENCRYPTED_PREFIX)) {
      this.options.secretStorage.assertCanWrite();
    }
    await writeFileAtomically(this.options.identityPath, `${contents}\n`, {
      mode: 0o600,
    });
    await this.recordDeviceId(keyPair);
    this.identityWritten();
  }

  private identityWritten(): void {
    try {
      this.options.onIdentityWritten?.();
    } catch {}
  }

  private recordDeviceId(keyPair: DeviceKeyPair): Promise<boolean> {
    return recordDeviceId(this.options.deviceIdRecord, keyPair);
  }
}

async function readIdentityBytes(identityPath: string): Promise<Buffer | null> {
  try {
    return await readFile(identityPath);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw new RemoteIdentityUnavailableError();
  }
}

async function readIdentityFile(identityPath: string): Promise<string | null> {
  const bytes = await readIdentityBytes(identityPath);
  return bytes === null ? null : bytes.toString('utf8').trim();
}

function parseIdentity(
  secretStorage: SecretStoragePolicy,
  text: string,
): DeviceKeyPair {
  try {
    if (text.startsWith(IDENTITY_ENCRYPTED_PREFIX)) {
      const decrypted = secretStorage.decrypt(
        Buffer.from(text.slice(IDENTITY_ENCRYPTED_PREFIX.length), 'base64'),
      );
      return importDeviceKeyPair(Buffer.from(decrypted, 'base64'));
    }
    if (text.startsWith(IDENTITY_PLAIN_PREFIX)) {
      return importDeviceKeyPair(
        Buffer.from(text.slice(IDENTITY_PLAIN_PREFIX.length), 'base64'),
      );
    }
  } catch (error) {
    throw new RemoteIdentityUnavailableError(error);
  }
  throw new RemoteIdentityUnavailableError();
}

async function recordDeviceId(
  record: RemoteAccessStoreOptions['deviceIdRecord'],
  keyPair: DeviceKeyPair,
): Promise<boolean> {
  if (!record?.enabled) return false;
  try {
    await writeFileAtomically(
      record.path,
      formatRemoteControlDeviceIdRecord(keyPair),
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

export function createMigrationDeviceKeySource(
  options: Pick<
    RemoteAccessStoreOptions,
    'identityPath' | 'secretStorage' | 'deviceIdRecord'
  >,
): { read(): Promise<Uint8Array | null> } {
  return {
    read: async () => {
      const text = await readIdentityFile(options.identityPath);
      if (text === null) return null;
      const identity = parseIdentity(options.secretStorage, text);
      if (!(await recordDeviceId(options.deviceIdRecord, identity)))
        return null;
      return exportDeviceKeyPair(identity);
    },
  };
}

export type DeviceKeySeedRead =
  | {
      readonly kind: 'seed';
      readonly generation: string;
      readonly key: Uint8Array;
    }
  | { readonly kind: 'none' };

export function createDeviceKeySeedSource(
  options: Pick<
    RemoteAccessStoreOptions,
    'identityPath' | 'secretStorage' | 'deviceIdRecord'
  >,
): { read(): Promise<DeviceKeySeedRead> } {
  return {
    read: async () => {
      const bytes = await readIdentityBytes(options.identityPath);
      if (bytes === null) return { kind: 'none' };
      const generation = createHash('sha256').update(bytes).digest('hex');
      const identity = parseIdentity(
        options.secretStorage,
        bytes.toString('utf8').trim(),
      );
      if (!(await recordDeviceId(options.deviceIdRecord, identity)))
        return { kind: 'none' };
      return { kind: 'seed', generation, key: exportDeviceKeyPair(identity) };
    },
  };
}

export function upsertPairedDevice(
  list: ReadonlyArray<PairedDevice>,
  device: PairedDevice,
): PairedDevice[] {
  return [
    ...list.filter((entry) => entry.deviceId !== device.deviceId),
    device,
  ];
}
