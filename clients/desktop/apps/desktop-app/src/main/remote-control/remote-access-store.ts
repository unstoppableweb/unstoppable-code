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
    /**
     * The controller profile the relay authenticated when it paired or last
     * narrowed. Absent in pairings saved before kinds: those are desktop.
     */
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
  /**
   * Paired computers that control this one may install its updates. Absent
   * until first set; the service supplies the platform's default.
   */
  allowRemoteUpdates: z.boolean().optional(),
  /**
   * Whether this device syncs its plugin, MCP and pipeline inventory to the
   * web (CAN-5986). Absent reads as on. A data-sharing opt-out, not an
   * access grant, so `withoutNewGrants` passes it through.
   */
  inventorySyncEnabled: z.boolean().optional(),
  /**
   * The accounts (Remote Control's `signedInAccount` keys) whose synced
   * documents for this device still need deleting after an opt-out. Each
   * delete runs while its account is signed in. Stays in this file and in
   * main: `RemoteControlState` never carries it.
   */
  inventoryDeletePendingForUserIds: z.array(z.string().min(1)).optional(),
  /**
   * Every key form (`signedInAccountKeys`: a server ID and a credential
   * digest) of each account seen signed in on this install, newest first,
   * so the first entry is the last account signed in. Turning inventory sync
   * off while signed out queues that account's delete, and a pending delete
   * matches an account under any form it was ever seen with, even after
   * another account signed in. Bounded; signing out keeps it. Main only,
   * like `inventoryDeletePendingForUserIds`.
   */
  inventoryAccountKeyForms: z
    .array(z.array(z.string().min(1)).min(1))
    .optional(),
  /**
   * The single key an earlier build of this change wrote for the last
   * signed-in account; read as a one-account `inventoryAccountKeyForms` and
   * dropped on the next write.
   */
  inventoryLastSignedInAccount: z.string().min(1).optional(),
  /** Computers this device may control. */
  pairedHosts: z.array(PairedDeviceSchema),
  /** Devices allowed to control this computer. */
  pairedControllers: z.array(PairedDeviceSchema),
  /**
   * Set once the Portal opt-in was folded into `allowIncoming`, so the
   * one-time migration never runs again.
   */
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

/** This device's key exists but cannot be read right now. */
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

/**
 * The controller `previous` already allowed for this device: the new record
 * when it grants nothing more (same kind, or desktop narrowed to a restricted
 * profile), the old one while a different profile waits for its save, or
 * null when the device is new.
 */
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

/** `next` with every permission `previous` did not already grant removed. */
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
          // Only a saved opt-in counts: a missing value means off on Linux.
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

/**
 * CAN-5865 q-11 route B: Windows builds of a migrating flavor seal the device
 * key into the daemon's `remote-control-device-key.mirror` family where the
 * sender switch is on (internal x64 builds). macOS keeps the B3 copy slot.
 */
export const WINDOWS_DEVICE_KEY_SEED = Object.freeze({
  enabled:
    hostOperatingSystem() === 'win32' &&
    WINDOWS_DEVICE_KEY_SEED_SENDER &&
    migratingBuild(),
});

/**
 * CAN-8407: the public record of this device's key that the daemon checks a
 * copy against. Written only where a copy runs (CAN-9055 B3): macOS builds of
 * a migrating flavor, and Windows ones once the seed sender is on (CAN-5865),
 * so no other host gains a file.
 */
export const REMOTE_CONTROL_DEVICE_ID_RECORD = Object.freeze({
  enabled:
    (hostOperatingSystem() === 'darwin' && migratingBuild()) ||
    WINDOWS_DEVICE_KEY_SEED.enabled,
});

export interface RemoteAccessStoreOptions {
  settingsPath: string;
  identityPath: string;
  secretStorage: SecretStoragePolicy;
  /** Where to keep `{deviceId, publicKey}` for the daemon, while enabled. */
  deviceIdRecord?: { readonly enabled: boolean; readonly path: string };
  /**
   * CAN-5865: called after a new key and its record are written, or after
   * loading a saved key rewrote its record, so the key is seeded after that
   * write without waiting for the next attach. Must not throw.
   */
  onIdentityWritten?: () => void;
}

/**
 * Persists this device's remote-control identity, its "allow incoming"
 * setting, and both directions of pinned pairings. The identity key is
 * encrypted with the OS keychain when available and written owner-only
 * either way.
 */
export class RemoteAccessStore {
  private cache: RemoteControlFile | null = null;
  private identityCache: DeviceKeyPair | null = null;
  private identityLoad: Promise<DeviceKeyPair> | null = null;
  private settingsLoad: Promise<RemoteControlFile> | null = null;
  private updateChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: RemoteAccessStoreOptions) {}

  /** Last loaded settings without IO; null before the first read. */
  peek(): RemoteControlFile | null {
    return this.cache;
  }

  read(): Promise<RemoteControlFile> {
    if (this.cache) return Promise.resolve(this.cache);
    // Every caller, updates included, shares one load.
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
    } catch {
      // Missing or unreadable settings start from the safe default: off.
    }
    // A change committed meanwhile is newer than the file just read.
    this.cache ??= parsed;
    return this.cache;
  }

  /**
   * Applies a change and persists it. Updates run one at a time, each on the
   * state the previous one committed, so concurrent changes are never lost.
   * Revocations reach the cache before the write, so authorization checks see
   * them at once; grants reach it only once they are saved.
   */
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

  /** Settles once every update queued so far has finished, saved or not. */
  whenIdle(): Promise<void> {
    return this.updateChain;
  }

  /**
   * This device's key, created on first use. A key that exists but cannot be
   * read (for example while the OS keychain is locked) is an error rather
   * than a reason to replace it: every paired computer pinned that key.
   */
  async identity(): Promise<DeviceKeyPair> {
    if (this.identityCache) return this.identityCache;
    this.identityLoad ??= this.loadIdentity().finally(() => {
      this.identityLoad = null;
    });
    return this.identityLoad;
  }

  /**
   * This device's saved key, or null when it has none; never creates one
   * (CAN-7468: sign-out revokes it even before Remote Control loads it).
   */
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
    // The record's rename can land while the daemon checks a seed against it,
    // which refuses that seed: seed again after it.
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
      // Retain only the existing explicit native-false/missing fallback.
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
    } catch {
      // A re-seed never fails loading or creating the key.
    }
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

/**
 * Rewrites the public record from the key (CAN-8407), never reading what is
 * there: the rename replaces a pipe, link or stale file. Best effort: the
 * daemon checks every key it copies against the record, so a missing or
 * stale one only delays the copy until the next load repairs it.
 */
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
    // Remote Control never depends on the record.
    return false;
  }
}

/**
 * CAN-8407: the migration launcher's only source of the saved device key,
 * minted by trusted composition and passed straight to the launch.
 */
export function createMigrationDeviceKeySource(
  options: Pick<
    RemoteAccessStoreOptions,
    'identityPath' | 'secretStorage' | 'deviceIdRecord'
  >,
): { read(): Promise<Uint8Array | null> } {
  return {
    /** The key file on every read, never a cache; never creates a key. The caller zeroes the bytes. */
    read: async () => {
      const text = await readIdentityFile(options.identityPath);
      if (text === null) return null;
      const identity = parseIdentity(options.secretStorage, text);
      // The daemon offers by the record, so a key whose record didn't land stays home.
      if (!(await recordDeviceId(options.deviceIdRecord, identity)))
        return null;
      return exportDeviceKeyPair(identity);
    },
  };
}

export type DeviceKeySeedRead =
  | {
      readonly kind: 'seed';
      /** SHA-256 hex of the exact key-file bytes, as the daemon hashes them. */
      readonly generation: string;
      /** PKCS#8; the caller zeroes it. */
      readonly key: Uint8Array;
    }
  | { readonly kind: 'none' };

/**
 * CAN-5865 q-11 route B: the Windows device-key seed's source. Reads the key
 * file once as raw bytes, so the generation is the hash of exactly the bytes
 * the key came from (the text reader trims). Never creates a key.
 */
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
      // The daemon checks the key against the record: without it, stay home.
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
