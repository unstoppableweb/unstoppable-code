import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  PlatformKeySlotReadResult,
  PlatformProcessInspection,
  PlatformSecureFileServices,
} from '@canopy/core-runtime';
import { createVaultKeyHolder } from '../../../core-runtime/src/node/vault/repository/key-holder';
import { createHostTrustGeneration } from '../prepared-trust';
import * as nativeFactory from '../secret-protection';
import {
  createNativeArtifactAuthorizer,
  loadPreparedNativeArtifact,
  nativeArtifactSnapshotRoot,
  type NativeArtifactAuthorizer,
  type PreparedNativeArtifact,
} from '../secret-protection/authorization';
import * as catalog from '../secret-protection/catalog';
import { createNativeSecretProtectionOwner } from '../secret-protection/owner';

const FILE = catalog.NATIVE_VAULT_FILE;
const intended = Buffer.from('product-native-final-signed-bytes');
const altered = Buffer.alloc(intended.length, 1);
const platform =
  process.platform === 'darwin' || process.platform === 'win32'
    ? process.platform
    : 'linux';
const product = {
  os: process.platform,
  brandId: 'canopy',
  build: 'dev',
  authorityId: 'a'.repeat(64),
  windowsPrincipalSid: 'S-1-5-21-123-456-789-1001',
} as const;

let directory = '';
let distribution = '';
let data = '';
let root = '';
let shipped = '';
let owner: PlatformProcessInspection;
let authorizers: NativeArtifactAuthorizer[];
let onInspect: () => unknown;
let onPermission: (path: string) => void;
let load: jest.SpyInstance;

const signal = (): AbortSignal => new AbortController().signal;
const once = <T extends unknown[]>(
  act: (...args: T) => void,
): ((...args: T) => void) => {
  let done = false;
  return (...args) => {
    if (done) return;
    done = true;
    act(...args);
  };
};
function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open: () => open() };
}

function compiled(): catalog.NativeArtifactCatalog {
  return {
    schema: 1,
    generation: randomUUID(),
    brandId: 'canopy',
    build: 'dev',
    version: '1',
    buildId: '',
    member: {
      id: 'vault-key-slots',
      filename: FILE,
      platform,
      architectures: platform === 'darwin' ? ['arm64', 'x64'] : [process.arch],
      compatibility: 'node-api-8-product-v1',
      dependencyPolicy: catalog.NATIVE_DEPENDENCY_POLICIES[platform],
      state: 'present',
      byteLength: intended.length,
      sha256: createHash('sha256').update(intended).digest('hex'),
    },
  };
}
const compile = (value: catalog.NativeArtifactCatalog | undefined): unknown =>
  jest.mocked(catalog.compiledNativeArtifactCatalog).mockReturnValue(value);

const permissions: PlatformSecureFileServices['permissions'] = ({
  path,
  kind,
}) => {
  onPermission(path);
  const stat = lstatSync(path);
  const real = kind === 'directory' ? stat.isDirectory() : stat.isFile();
  return Promise.resolve(
    real ? { state: 'private' } : { state: 'insecure', reason: 'redirected' },
  );
};
const storage = (): Parameters<typeof createNativeArtifactAuthorizer>[0] => ({
  canonicalDataRoot: data,
  distributionDirectory: distribution,
  supervision: {
    inspectProcess: async () => {
      await onInspect();
      return owner;
    },
  },
  secureFiles: { permissions },
});
function make(): NativeArtifactAuthorizer {
  const authorizer = createNativeArtifactAuthorizer(storage());
  authorizers.push(authorizer);
  return authorizer;
}
const status = async (
  preparedNative: PreparedNativeArtifact | undefined,
): Promise<string> => {
  const services = nativeFactory.createSecretProtectionServices({
    ...product,
    preparedNative,
  });
  return (await services.status({ signal: signal() })).state;
};
const runOwner = (): ReturnType<typeof createNativeSecretProtectionOwner> =>
  createNativeSecretProtectionOwner({ ...product, ...storage() });

function snapshot(): string {
  const run = readdirSync(root).find((name) =>
    existsSync(join(root, name, FILE)),
  );
  if (!run) throw new Error('No snapshot');
  return join(root, run, FILE);
}

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'native-')));
  distribution = join(directory, 'distribution');
  data = join(directory, 'application-data');
  root = nativeArtifactSnapshotRoot(data);
  shipped = join(distribution, FILE);
  mkdirSync(distribution, { mode: 0o700 });
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(shipped, intended);
  owner = { state: 'running', startIdentity: 'this-process' };
  authorizers = [];
  onInspect = (): undefined => undefined;
  onPermission = (): undefined => undefined;
  jest
    .spyOn(catalog, 'compiledNativeArtifactCatalog')
    .mockReturnValue(compiled());
  const abi =
    platform === 'win32' ? 'windows-credential-v1' : 'linux-secret-service-v1';
  load = jest.spyOn(process, 'dlopen').mockImplementation((module, path) => {
    expect(readFileSync(path.toString())).toEqual(intended);
    const run = (): Promise<unknown> => Promise.resolve({ code: 'ok' });
    Object.defineProperty(module, 'exports', {
      value: { fixture: false, abi, run },
    });
  });
});
afterEach(async () => {
  await Promise.all(authorizers.map((authorizer) => authorizer.dispose()));
  jest.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe('the key storage helper runs only if it is the one we shipped', () => {
  const other = (): string => join(directory, 'other');
  it.each<[string, () => void]>([
    ['is missing', (): void => rmSync(shipped)],
    ['is empty', (): void => writeFileSync(shipped, '')],
    [
      'is cut short',
      (): void =>
        writeFileSync(shipped, intended.subarray(0, intended.length - 1)),
    ],
    [
      'has other bytes, even with a matching receipt',
      (): void => {
        writeFileSync(shipped, altered);
        const sha256 = createHash('sha256').update(altered).digest('hex');
        writeFileSync(
          `${shipped}.payload.json`,
          JSON.stringify({ schema: 1, sha256 }),
        );
      },
    ],
    [
      'is a link',
      (): void => {
        renameSync(shipped, other());
        symlinkSync(other(), shipped);
      },
    ],
    ['is shared with another path', (): void => linkSync(shipped, other())],
    [
      'is a folder',
      (): void => {
        rmSync(shipped);
        mkdirSync(shipped);
      },
    ],
  ])('not when it %s', async (_name, change) => {
    change();
    const capability = await make().prepare();
    expect(capability).toBeUndefined();
    expect(await status(capability)).toBe('unavailable');
    expect(load).not.toHaveBeenCalled();
  });

  it('uses the checked bytes when the shipped file is replaced meanwhile', async () => {
    onPermission = once(() => writeFileSync(shipped, altered));
    const authorizer = make();
    const capability = await authorizer.prepare();
    expect(await status(capability)).toBe('available');
    expect(await status(capability)).toBe('available');
    expect(await authorizer.prepare()).toBe(capability);
    expect(await make().prepare()).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    expect(readFileSync(shipped)).toEqual(altered);
  });

  const loosened: [string, (path: string) => void][] = [
    ['file permissions', (path) => chmodSync(path, 0o644)],
    ['folder permissions', (path) => chmodSync(dirname(path), 0o755)],
  ];
  const posixOnly = platform === 'win32' ? [] : loosened;
  it.each<[string, (path: string) => void]>([
    ['bytes', (path): void => writeFileSync(path, altered)],
    [
      'file',
      (path): void => {
        renameSync(path, other());
        writeFileSync(path, intended, { mode: 0o600 });
      },
    ],
    [
      'link',
      (path): void => {
        renameSync(path, other());
        symlinkSync(other(), path);
      },
    ],
    [
      'owner record',
      (path): void => writeFileSync(join(dirname(path), 'owner.json'), '{}'),
    ],
    ...posixOnly,
  ])('not when our private copy has another %s', async (_name, change) => {
    const capability = await make().prepare();
    expect(capability).toBeDefined();
    change(snapshot());
    expect(await status(capability)).toBe('unavailable');
    expect(load).not.toHaveBeenCalled();
  });

  it('not when our private copy is replaced while it is checked', async () => {
    const replace = once((path: string) => {
      renameSync(path, other());
      writeFileSync(path, intended, { mode: 0o600 });
    });
    onPermission = (path): void => {
      if (path.endsWith(FILE)) replace(path);
    };
    expect(await make().prepare()).toBeUndefined();
  });

  it('not when the private folder is redirected', async () => {
    const redirected = join(directory, 'redirected');
    mkdirSync(redirected, { mode: 0o700 });
    onInspect = (): void => {
      renameSync(root, join(directory, 'prior-root'));
      symlinkSync(redirected, root, 'dir');
    };
    expect(await make().prepare()).toBeUndefined();
    expect(readdirSync(redirected)).toEqual([]);
  });

  it('not with a forged or copied permission', async () => {
    const capability = await make().prepare();
    for (const forged of [
      { scope: 'native-preparation' },
      { ...capability },
      structuredClone(capability),
      createHostTrustGeneration('package-admission').issue(),
      createHostTrustGeneration('native-preparation').issue(),
    ])
      expect(loadPreparedNativeArtifact(forged)).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(await status(capability)).toBe('available');
  });

  it('not after permission is withdrawn', async () => {
    const authorizer = make();
    const capability = await authorizer.prepare();
    const services = nativeFactory.createSecretProtectionServices({
      ...product,
      preparedNative: capability,
    });
    const state = async (): Promise<string> =>
      (await services.status({ signal: signal() })).state;
    expect(await state()).toBe('available');
    authorizer.invalidate();
    expect(await state()).toBe('unavailable');
    expect(await status(capability)).toBe('unavailable');
    expect(await authorizer.prepare()).toBeUndefined();
    compile(compiled());
    const copies = readdirSync(root);
    const pending = make();
    onPermission = (): void => pending.invalidate();
    expect(await pending.prepare()).toBeUndefined();
    expect(readdirSync(root)).toEqual(copies);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('not a second time from another copy, even after the first fails', async () => {
    load.mockImplementation(() => {
      throw new Error('native load failed');
    });
    const authorizer = make();
    const capability = await authorizer.prepare();
    expect(await status(capability)).toBe('unavailable');
    expect(await status(capability)).toBe('unavailable');
    expect(await make().prepare()).toBeUndefined();
    authorizer.invalidate();
    expect(await make().prepare()).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('not in a build that ships none, which stores nothing', async () => {
    const { member, ...rest } = compiled();
    const reason = 'development-toolchain-unavailable';
    for (const none of [
      undefined,
      { ...rest, member: { ...member, state: 'absent', reason } as const },
    ]) {
      compile(none);
      expect(await make().prepare()).toBeUndefined();
      expect(existsSync(root)).toBe(false);
    }
  });
});

describe('private copies of the helper', () => {
  it('are kept while in use, until their process is proven gone', async () => {
    const authorizer = make();
    expect(await status(await authorizer.prepare())).toBe('available');
    const path = snapshot();
    const record = readFileSync(join(dirname(path), 'owner.json'), 'utf8');
    expect(JSON.parse(record)).toMatchObject({
      pid: process.pid,
      startIdentity: 'this-process',
    });
    expect(path.startsWith(join(data, 'runtime'))).toBe(false);
    await authorizer.dispose();
    const unknown = join(root, 'unknown');
    mkdirSync(unknown);
    const reaper = make();
    for (const state of [
      owner,
      { state: 'unverifiable', reason: 'cannot observe' } as const,
      { state: 'running', startIdentity: 'another-process' } as const,
    ]) {
      owner = state;
      await reaper.reap();
      expect(existsSync(path)).toBe(true);
    }
    owner = { state: 'absent' };
    await reaper.reap();
    expect(readdirSync(root)).toEqual(['unknown']);
  });

  it('are removed at once when never used', async () => {
    const authorizer = make();
    await authorizer.prepare();
    await authorizer.dispose();
    expect(readdirSync(root)).toEqual([]);
  });

  it.each<[string, (folder: string) => void]>([
    [
      'an extra file',
      (folder): void => writeFileSync(join(folder, 'mine'), 'keep'),
    ],
    [
      'a newer owner record',
      (folder): void => {
        const file = join(folder, 'owner.json');
        const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(
          file,
          JSON.stringify(Object.assign({}, record, { schema: 2 })),
        );
      },
    ],
  ])('are never removed with %s', async (_name, change) => {
    const authorizer = make();
    await authorizer.prepare();
    const path = snapshot();
    change(dirname(path));
    await authorizer.dispose();
    owner = { state: 'absent' };
    await make().reap();
    expect(existsSync(path)).toBe(true);
  });
});

describe('key storage for one run of the app', () => {
  it('works until shutdown', async () => {
    const running = runOwner();
    const services = await running.services;
    expect(await services?.status({ signal: signal() })).toMatchObject({
      state: 'available',
    });
    running.closeAdmission();
    expect(await running.drain(signal())).toBe(true);
    await expect(services?.status({ signal: signal() })).rejects.toThrow();
  });

  it('refuses a helper from another build', async () => {
    compile({ ...compiled(), build: 'stable' });
    const running = runOwner();
    expect(await running.services).toBeNull();
    expect(await running.failure).toBe('identity_mismatch');
    expect(await running.drain(signal())).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it('never starts when shutdown comes first', async () => {
    const entered = gate();
    const held = gate();
    onInspect = (): Promise<void> => {
      entered.open();
      return held.wait;
    };
    const running = runOwner();
    await entered.wait;
    const draining = running.drain(signal());
    held.open();
    expect(await running.services).toBeNull();
    expect(await draining).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it('erases a key that arrives after its reader has gone', async () => {
    const material = new Uint8Array(32).fill(19);
    const entered = gate();
    const held = gate();
    jest
      .spyOn(nativeFactory, 'createSecretProtectionServices')
      .mockReturnValue({
        backend: 'macos_keychain',
        status: () => Promise.resolve({ state: 'available' }),
        readKeySlot: async (): Promise<PlatformKeySlotReadResult> => {
          entered.open();
          await held.wait;
          return { kind: 'present', material };
        },
        writeKeySlot: () => Promise.resolve({ kind: 'written' }),
        deleteKeySlot: () => Promise.resolve({ kind: 'deleted' }),
      });
    const running = runOwner();
    const slots = await running.services;
    if (!slots) throw new Error('No key storage');
    const holder = createVaultKeyHolder({
      slots,
      header: {
        vaultId: 'a'.repeat(20),
        wrappedDataKey: {
          nonce: new Uint8Array(12),
          ciphertext: new Uint8Array(32),
          tag: new Uint8Array(16),
        },
        createdAt: new Date().toISOString(),
      },
      clock: () => new Date(),
      probeTimeoutMs: 5_000,
      minProbeIntervalMs: 0,
    });
    const probe = holder.refresh();
    await entered.wait;
    holder.dispose();
    await probe;
    const draining = running.drain(signal());
    await new Promise((resolve) => setImmediate(resolve));
    held.open();
    expect(await draining).toBe(true);
    expect(material).toEqual(new Uint8Array(32));
  });
});
