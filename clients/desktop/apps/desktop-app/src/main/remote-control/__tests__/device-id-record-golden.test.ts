import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import type * as NodeOs from 'node:os';
import { join, sep } from 'node:path';
import {
  createRemoteControlDeviceKeySnapshot,
  REMOTE_CONTROL_DEVICE_ID_FILE,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
} from '@canopy/core-runtime/node/vault';
import {
  getResolvedCanopyDataDir,
  resetResolvedCanopyDataDirCache,
} from '@canopy/desktop-shared/canopy-paths';
import type { SecretStoragePolicy } from '../../lib/secure-storage-policy';
import { getDataDir, withCodeReviewStorageIdentity } from '../../lib/paths';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getRemoteChannelDispositions } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import {
  createMigrationDeviceKeySource,
  REMOTE_CONTROL_DEVICE_ID_RECORD,
  RemoteAccessStore,
} from '../remote-access-store';

// The resolver reads the native home, not Jest's sandboxed HOME.
jest.mock('node:os', () => {
  const actual: typeof NodeOs = jest.requireActual('node:os');
  return { ...actual, homedir: jest.fn(actual.homedir) };
});

/** A reversible stand-in for the OS keychain, so the key saves encrypted. */
const secretStorage: SecretStoragePolicy = {
  getStatus: (): never => {
    throw new Error('Not used by the relay key store.');
  },
  isWriteAvailable: (): boolean => true,
  nativeEncryptionAvailable: (): boolean => true,
  assertCanRead: (): void => undefined,
  assertCanWrite: (): void => undefined,
  encrypt: (text: string): Buffer => Buffer.from(`test:${text}`),
  decrypt: (ciphertext: Buffer): string => {
    const text = ciphertext.toString();
    if (!text.startsWith('test:')) throw new Error('Not encrypted here.');
    return text.slice('test:'.length);
  },
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'device-id-record-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function store(enabled = true): RemoteAccessStore {
  return new RemoteAccessStore({
    settingsPath: join(dir, 'remote-control.json'),
    identityPath: join(dir, REMOTE_CONTROL_DEVICE_KEY_FILE),
    secretStorage,
    deviceIdRecord: { enabled, path: join(dir, REMOTE_CONTROL_DEVICE_ID_FILE) },
  });
}
const keyPath = (): string => join(dir, REMOTE_CONTROL_DEVICE_KEY_FILE);
const recordPath = (): string => join(dir, REMOTE_CONTROL_DEVICE_ID_FILE);
function keyFile(): unknown {
  const stat = statSync(keyPath());
  return [readFileSync(keyPath(), 'utf8'), stat.mode, stat.mtimeMs];
}

describe('Remote Control device ID record for the daemon copy slot (CAN-8407)', () => {
  it('is compiled off', async () => {
    expect(REMOTE_CONTROL_DEVICE_ID_RECORD.enabled).toBe(false);
    await store(false).identity();
    expect(existsSync(recordPath())).toBe(false);
  });

  it('records the public half of a new key, which the daemon reads as its device ID', async () => {
    const identity = await store().identity();
    const record = readFileSync(recordPath(), 'utf8');
    expect(JSON.parse(record)).toEqual({
      version: 1,
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
    });
    expect(statSync(recordPath()).mode & 0o777).toBe(0o600);
    // No private bytes: the PKCS#8 export never appears in the record.
    const pkcs8 = identity.privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    expect(record).not.toContain(pkcs8.slice(-43));
    expect(
      await createRemoteControlDeviceKeySnapshot({ dataRoot: dir }).observe({
        flavorId: 'canopy-internal',
        secureMode: 'development',
      }),
    ).toEqual({ kind: 'present', generation: identity.deviceId });
  });

  it.each([
    ['missing', (): void => rmSync(recordPath())],
    [
      'stale',
      (): void =>
        writeFileSync(recordPath(), '{"version":1}\n', { mode: 0o600 }),
    ],
  ])(
    'repairs a %s record from the saved key without touching the key file',
    async (_name, damage) => {
      const { deviceId } = await store().identity();
      damage();
      const before = keyFile();
      const restarted = await store().identity();
      expect(restarted.deviceId).toBe(deviceId);
      expect(JSON.parse(readFileSync(recordPath(), 'utf8'))).toMatchObject({
        deviceId,
      });
      expect(keyFile()).toEqual(before);
    },
  );

  it.each([
    [
      'a named pipe',
      (): void => {
        execFileSync('mkfifo', [recordPath()]);
      },
    ],
    [
      'a symlink to a matching record',
      (record: string): void => {
        const elsewhere = join(dir, 'elsewhere.pub');
        writeFileSync(elsewhere, record, { mode: 0o600 });
        symlinkSync(elsewhere, recordPath());
      },
    ],
  ])(
    'replaces %s at the record path with a regular file, without stalling',
    async (_name, plant) => {
      const { deviceId } = await store().identity();
      const record = readFileSync(recordPath(), 'utf8');
      rmSync(recordPath());
      plant(record);
      const settled = await Promise.race([
        store()
          .identity()
          .then(() => 'loaded'),
        new Promise((resolve) => setTimeout(() => resolve('stalled'), 2000)),
      ]);
      if (settled === 'stalled') {
        // Release a reader blocked opening the pipe, so the run can exit.
        try {
          closeSync(
            openSync(recordPath(), constants.O_WRONLY | constants.O_NONBLOCK),
          );
        } catch {
          // Nothing is waiting on it.
        }
      }
      expect(settled).toBe('loaded');
      expect(lstatSync(recordPath()).isFile()).toBe(true);
      expect(JSON.parse(readFileSync(recordPath(), 'utf8'))).toMatchObject({
        deviceId,
      });
    },
  );

  it('keeps Remote Control working when the record cannot be written', async () => {
    const { deviceId } = await store(false).identity();
    // A folder where the record belongs: every write of it fails.
    mkdirSync(recordPath());
    expect((await store().identity()).deviceId).toBe(deviceId);
  });
});

describe('the saved key handed to the launcher (CAN-8407-5w)', () => {
  /** The launcher's key source, as trusted composition would mint it. */
  function source(enabled = true): { read(): Promise<Uint8Array | null> } {
    return createMigrationDeviceKeySource({
      identityPath: keyPath(),
      secretStorage,
      deviceIdRecord: { enabled, path: recordPath() },
    });
  }

  it('hands over the saved PKCS#8 and refreshes the record, without touching the key file', async () => {
    const identity = await store().identity();
    rmSync(recordPath());
    const before = keyFile();
    const pkcs8 = await source().read();
    expect(
      pkcs8 &&
        Buffer.from(pkcs8).equals(
          identity.privateKey.export({ format: 'der', type: 'pkcs8' }),
        ),
    ).toBe(true);
    expect(JSON.parse(readFileSync(recordPath(), 'utf8'))).toMatchObject({
      deviceId: identity.deviceId,
    });
    expect(keyFile()).toEqual(before);
  });

  it('reads the key file on every read: gone gives null and no record, replaced gives the new key', async () => {
    await store().identity();
    const launcher = source();
    expect(await launcher.read()).not.toBeNull();
    rmSync(keyPath());
    rmSync(recordPath());
    expect(await launcher.read()).toBeNull();
    expect(existsSync(recordPath())).toBe(false);
    const replaced = await store().identity();
    const pkcs8 = await launcher.read();
    expect(
      pkcs8 &&
        Buffer.from(pkcs8).equals(
          replaced.privateKey.export({ format: 'der', type: 'pkcs8' }),
        ),
    ).toBe(true);
  });

  // The daemon offers by the record, so a key whose record didn't land stays home.
  it.each([
    ['cannot be written', true],
    ['is compiled off', false],
  ])('hands over nothing when the record %s', async (_name, enabled) => {
    await store().identity();
    rmSync(recordPath());
    // A folder where the record belongs: every write of it fails.
    mkdirSync(recordPath());
    expect(await source(enabled).read()).toBeNull();
  });

  // Pin: no saved key means no key, no record and nothing to send.
  it('returns null without a saved key, and creates neither file', async () => {
    expect(await source().read()).toBeNull();
    expect(existsSync(keyPath())).toBe(false);
    expect(existsSync(recordPath())).toBe(false);
  });

  // SWAN: the store itself hands the key to no one; only the minted source can.
  it('leaves the Remote Control store with no way to export the key', () => {
    expect(
      Object.getOwnPropertyNames(RemoteAccessStore.prototype),
    ).not.toContain('exportSavedIdentityForMigration');
  });

  // SWAN (static until 5w-3): no main IPC channel and no relayed channel carries it.
  it('exposes the key source on no IPC channel and no relayed channel', () => {
    const carriesKey = (name: string): boolean =>
      /device-?key|deviceKey|exportSavedIdentity|identity-?export/i.test(name);
    expect(Object.values(IPC_CHANNELS).filter(carriesKey)).toEqual([]);
    expect(
      [...getRemoteChannelDispositions().keys()].filter(carriesKey),
    ).toEqual([]);
  });
});

describe('the daemon reads the record from the folder Electron keeps the key in (CAN-8407)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    // Back to the real home for the store rows.
    jest
      .mocked(homedir)
      .mockImplementation(jest.requireActual<typeof NodeOs>('node:os').homedir);
    resetResolvedCanopyDataDirCache();
  });

  it.each([
    ['an override', (): void => void (process.env.CANOPY_DATA_DIR = dir)],
    [
      'the build root',
      (): void => {
        delete process.env.CANOPY_DATA_DIR;
        delete process.env.CANOPY_SECURE_DATA_DIR;
        jest.mocked(homedir).mockReturnValue(dir);
      },
    ],
  ])('for every runtime mode with %s', async (_name, setUp) => {
    setUp();
    resetResolvedCanopyDataDirCache();
    // Every root resolves inside the fixture before anything is created there.
    const fixture = [dir, realpathSync(dir)];
    const inside = (path: string): boolean =>
      fixture.some((root) => path === root || path.startsWith(`${root}${sep}`));
    expect(inside(getDataDir())).toBe(true);
    for (const mode of ['prod', 'rc', 'dev'] as const) {
      resetResolvedCanopyDataDirCache();
      expect(inside(getResolvedCanopyDataDir(mode).path)).toBe(true);
    }
    resetResolvedCanopyDataDirCache();
    // electron-remote-control: the key folder.
    mkdirSync(getDataDir(), { recursive: true });
    const electron = realpathSync(getDataDir());
    // electron-daemon-host: the daemon's --data-root, for each runtime mode.
    for (const mode of ['prod', 'rc', 'dev'] as const) {
      resetResolvedCanopyDataDirCache();
      mkdirSync(getResolvedCanopyDataDir(mode).path, { recursive: true });
      expect(realpathSync(getResolvedCanopyDataDir(mode).path)).toBe(electron);
    }
    // A code-review scope pins the same folder, never another.
    expect(
      realpathSync(
        await withCodeReviewStorageIdentity(() =>
          Promise.resolve(getDataDir()),
        ),
      ),
    ).toBe(electron);
  });
});
