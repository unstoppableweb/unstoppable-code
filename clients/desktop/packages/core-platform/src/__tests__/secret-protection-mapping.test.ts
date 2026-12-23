import { createSecretProtectionServices } from './fixtures/authorized-native-loader';
import type { PlatformSecretProtectionServices } from '@canopy/core-runtime';
import {
  createDarwinSecretProtection,
  type KeychainNative,
  type NativeOperation,
} from '../secret-protection/darwin';
import { type SecretProtectionOptions } from '../secret-protection';
import {
  createLinuxSecretProtection,
  type SecretServiceNative,
} from '../secret-protection/linux';
import { createNativeProtectionLifetime } from '../secret-protection/lifetime';
import { createWindowsClosureWitness } from '../supervision/windows-closure';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runSecretProtectionConformance } from '@canopy/core-runtime/platform/testing';
import { createSecureFileServices } from '../secure-files';
import {
  createKeyFileSecretProtection,
  serverKeyFileFolder,
} from '../secret-protection/key-file';
import {
  createSecretProtectionOwner,
  type NativeSecretProtectionOwner,
} from '../secret-protection/owner';
import {
  readSecretProtectionSelection,
  secretProtectionSelectionPath,
  writeSecretProtectionSelection,
} from '../secret-protection/selection';
import {
  hasServerSecretProtection,
  serverSecretProtectionSandboxDeniedReadPaths,
} from '../secret-protection/server';

const namespace = {
  service: 'canopy.stable.vault',
  authorityId: 'a'.repeat(64),
};
const call = (): { signal: AbortSignal; interaction: 'never' } => ({
  signal: new AbortController().signal,
  interaction: 'never',
});
const slot = { name: 'vault-test' };
const options: SecretProtectionOptions = {
  os: 'darwin',
  nativePath: '/missing/keychain.node',
  brandId: 'canopy',
  build: 'stable',
  authorityId: namespace.authorityId,
};

function held<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = (): void => {
    throw new Error('not ready');
  };
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(reply: unknown = { code: 'ok' }): {
  port: PlatformSecretProtectionServices;
  run: jest.Mock<Promise<unknown>, Parameters<KeychainNative['run']>>;
} {
  const run = jest.fn<Promise<unknown>, Parameters<KeychainNative['run']>>(() =>
    Promise.resolve(reply),
  );
  return {
    port: createDarwinSecretProtection(() => ({ run }), namespace),
    run,
  };
}

describe('macOS key slots: closed native outcome contract', () => {
  test.each([
    'locked',
    'denied',
    'interaction_required',
    'unavailable',
    'unsupported_session',
  ])('%s never becomes absence', async (code) => {
    const { port } = harness({ code, raw: 'sensitive' });
    const reason = code === 'unsupported_session' ? 'unavailable' : code;
    expect(await port.readKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason,
    });
    expect(
      await port.writeKeySlot(slot, new Uint8Array([1]), {
        ...call(),
        mode: 'create',
      }),
    ).toEqual({ kind: 'blocked', reason });
    expect(await port.deleteKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason,
    });
  });
  test.each([
    undefined,
    null,
    {},
    { code: -25293 },
    { code: 'new_failure', raw: 'sensitive' },
  ])('unknown failures fail closed without diagnostics: %p', async (value) => {
    const { port, run } = harness();
    run.mockResolvedValue(value);
    expect(await port.readKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason: 'unavailable',
    });
    expect(await port.status(call())).toEqual({
      state: 'unavailable',
      reason: 'backend_failed',
    });
    expect(
      await port.writeKeySlot(slot, new Uint8Array([1]), {
        ...call(),
        mode: 'create',
      }),
    ).toEqual({ kind: 'uncertain' });
    expect(await port.deleteKeySlot(slot, call())).toEqual({
      kind: 'uncertain',
    });
  });
  test.each([
    {
      code: 'unknown',
      read: 'blocked',
      write: 'uncertain',
      remove: 'uncertain',
    },
    { code: 'failed', read: 'blocked', write: 'failed', remove: 'uncertain' },
    { code: 'absent', read: 'absent', write: 'uncertain', remove: 'absent' },
    {
      code: 'conflict',
      read: 'blocked',
      write: 'conflict',
      remove: 'uncertain',
    },
  ])(
    'completed $code outcomes are not invented',
    async ({ code, read, write, remove }) => {
      const { port } = harness({ code });
      expect(await port.readKeySlot(slot, call())).toEqual(
        read === 'blocked'
          ? { kind: 'blocked', reason: 'unavailable' }
          : { kind: read },
      );
      expect(
        await port.writeKeySlot(slot, new Uint8Array([1]), {
          ...call(),
          mode: 'create',
        }),
      ).toEqual({ kind: write });
      expect(await port.deleteKeySlot(slot, call())).toEqual({ kind: remove });
    },
  );
  test.each([
    { code: 'ok', expected: { state: 'available' } },
    { code: 'locked', expected: { state: 'locked', evidence: 'reported' } },
    { code: 'interaction_required', expected: { state: 'unknown' } },
    {
      code: 'absent',
      expected: { state: 'unavailable', reason: 'backend_failed' },
    },
  ])(
    'status observes protection, not slot presence: $code',
    async ({ code, expected }) => {
      const { port } = harness({ code });
      expect(await port.status(call())).toEqual(expected);
    },
  );
  test.each([0, 1025])(
    'malformed recovered material is corrupt and erased (%i bytes)',
    async (length) => {
      const bytes = Buffer.alloc(length, 19);
      const { port } = harness({ code: 'ok', material: bytes });
      expect(await port.readKeySlot(slot, call())).toEqual({ kind: 'corrupt' });
      expect(bytes.every((value) => value === 0)).toBe(true);
    },
  );
  test('read results are fresh, and native material is erased even on failure', async () => {
    const bytes = Buffer.from([1, 2, 3]);
    const { port, run } = harness({ code: 'ok', material: bytes });
    const value = await port.readKeySlot(slot, call());
    expect(bytes).toEqual(Buffer.alloc(3));
    expect(value.kind).toBe('present');
    if (value.kind !== 'present') throw new Error('no material');
    expect([...value.material]).toEqual([1, 2, 3]);
    value.material.fill(0);
    const failed = Buffer.from([19]);
    run.mockResolvedValue({ code: 'unavailable', material: failed });
    expect(await port.readKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason: 'unavailable',
    });
    expect(failed[0]).toBe(0);
  });
  test('native errors and their secret diagnostics never escape', async () => {
    const { port, run } = harness();
    run.mockRejectedValue(new Error('secret OS failure with path'));
    expect(await port.status(call())).toEqual({
      state: 'unavailable',
      reason: 'backend_failed',
    });
    expect(await port.readKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason: 'unavailable',
    });
    expect(
      await port.writeKeySlot(slot, new Uint8Array([1]), {
        ...call(),
        mode: 'create',
      }),
    ).toEqual({ kind: 'uncertain' });
    expect(await port.deleteKeySlot(slot, call())).toEqual({
      kind: 'uncertain',
    });
  });
});

describe('macOS key slots: validation, ownership and cancellation', () => {
  test.each([
    '',
    '-leading',
    'UPPER',
    '../x',
    'a/b',
    'nul\0',
    'x\n',
    'x'.repeat(65),
  ])('invalid name never reaches native: %p', async (name) => {
    const { port, run } = harness();
    await expect(port.readKeySlot({ name }, call())).rejects.toBeInstanceOf(
      TypeError,
    );
    await expect(
      port.writeKeySlot({ name }, new Uint8Array([1]), {
        ...call(),
        mode: 'create',
      }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(port.deleteKeySlot({ name }, call())).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(run).not.toHaveBeenCalled();
  });
  test.each([0, 1025])(
    'invalid size never reaches native: %i',
    async (size) => {
      const { port, run } = harness();
      await expect(
        port.writeKeySlot(slot, new Uint8Array(size), {
          ...call(),
          mode: 'create',
        }),
      ).rejects.toBeInstanceOf(TypeError);
      expect(run).not.toHaveBeenCalled();
    },
  );
  test.each([1, 1024])(
    'valid size with Buffer view is copied immediately and erased after completion: %i',
    async (size) => {
      const { port, run } = harness();
      const input = Buffer.alloc(size + 2, 42).subarray(1, size + 1);
      const pending = held<unknown>();
      run.mockReturnValue(pending.promise);
      const writing = port.writeKeySlot(slot, input, {
        ...call(),
        mode: 'create',
      });
      input.fill(20);
      await Promise.resolve();
      const owned = run.mock.calls[0]?.[3];
      expect(owned).toEqual(new Uint8Array(size).fill(42));
      pending.resolve({ code: 'ok' });
      expect(await writing).toEqual({ kind: 'written' });
      expect(owned).toEqual(new Uint8Array(size));
      expect(input.every((value) => value === 20)).toBe(true);
    },
  );
  test('pre-aborted calls start no native work', async () => {
    const { port, run } = harness();
    const control = new AbortController();
    const reason = new Error('abort');
    control.abort(reason);
    const aborted = { ...call(), signal: control.signal };
    await expect(port.status(aborted)).rejects.toBe(reason);
    await expect(port.readKeySlot(slot, aborted)).rejects.toBe(reason);
    await expect(
      port.writeKeySlot(slot, new Uint8Array([1]), {
        ...aborted,
        mode: 'create',
      }),
    ).rejects.toBe(reason);
    await expect(port.deleteKeySlot(slot, aborted)).rejects.toBe(reason);
    expect(run).not.toHaveBeenCalled();
  });
  test('queued-aborted calls start no native work; serialization recovers', async () => {
    const { port, run } = harness();
    const pending = held<unknown>();
    run.mockReturnValueOnce(pending.promise);
    const first = port.readKeySlot(slot, call());
    const control = new AbortController();
    const reason = new Error('queued abort');
    const queued = port.writeKeySlot(slot, Buffer.from([9]), {
      ...call(),
      signal: control.signal,
      mode: 'create',
    });
    const rejected = expect(queued).rejects.toBe(reason);
    control.abort(reason);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    pending.resolve({ code: 'absent' });
    await first;
    await rejected;
    await port.status(call());
    expect(run).toHaveBeenCalledTimes(2);
  });
  test.each<NativeOperation>(['create', 'replace', 'delete'])(
    'in-flight %s cancellation awaits actual native completion',
    async (operation) => {
      const { port, run } = harness();
      const pending = held<unknown>();
      run.mockReturnValueOnce(pending.promise);
      const control = new AbortController();
      const active = { ...call(), signal: control.signal };
      const work =
        operation === 'delete'
          ? port.deleteKeySlot(slot, active)
          : port.writeKeySlot(slot, new Uint8Array([9]), {
              ...active,
              mode: operation === 'create' ? 'create' : 'replace',
            });
      let settled = false;
      void work.then(() => {
        settled = true;
      });
      await Promise.resolve();
      control.abort(new Error('in flight'));
      await Promise.resolve();
      expect(settled).toBe(false);
      if (operation !== 'delete')
        expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([9]));
      pending.resolve({ code: 'ok' });
      expect(await work).toEqual({
        kind: operation === 'delete' ? 'deleted' : 'written',
      });
      if (operation !== 'delete')
        expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
    },
  );
  test('a completed uncertain mutation cannot land later and a later abort has no effect', async () => {
    const { port, run } = harness({ code: 'uncertain' });
    const control = new AbortController();
    expect(
      await port.writeKeySlot(slot, Buffer.from([1]), {
        ...call(),
        signal: control.signal,
        mode: 'create',
      }),
    ).toEqual({ kind: 'uncertain' });
    control.abort();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
  });
  test('allowed access to an unlocked backend preserves namespace snapshots', async () => {
    const { run } = harness();
    const selected = { ...namespace };
    const port = createDarwinSecretProtection(() => ({ run }), selected);
    const name = { name: 'original' };
    const work = port.readKeySlot(name, { ...call(), interaction: 'allowed' });
    name.name = 'changed';
    selected.service = 'canopy.internal.vault';
    selected.authorityId = 'b'.repeat(64);
    await work;
    expect(run.mock.calls[0]).toEqual([
      'read',
      namespace.service,
      `${namespace.service}/${namespace.authorityId}/original`,
      new Uint8Array(),
    ]);
  });
  test('invalid mode/interaction fails before the backend', async () => {
    const { port, run } = harness();
    const loose: {
      readKeySlot(...args: unknown[]): Promise<unknown>;
      writeKeySlot(...args: unknown[]): Promise<unknown>;
    } = port;
    await expect(
      loose.readKeySlot(slot, { ...call(), interaction: 'ask' }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      loose.writeKeySlot(slot, Buffer.from([1]), { ...call(), mode: 'upsert' }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('macOS key slots: trusted composition refuses unsupported access', () => {
  test.each<Partial<SecretProtectionOptions>>([
    { os: 'linux' },
    { authorityId: undefined },
    { nativePath: 'relative.node' },
    {},
  ])('unavailable composition never falls back: %p', async (overrides) => {
    const port = createSecretProtectionServices({ ...options, ...overrides });
    expect((await port.status(call())).state).toBe('unavailable');
    expect(await port.readKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason: 'unavailable',
    });
  });
  test('malformed authority/brand identities reject before loading', () => {
    expect(() =>
      createSecretProtectionServices({ ...options, authorityId: '../root' }),
    ).toThrow(TypeError);
    expect(() =>
      createSecretProtectionServices({ ...options, brandId: 'x/evil' }),
    ).toThrow(TypeError);
  });
});

describe('macOS key slots: V-3 and V-6 brand + build policy', () => {
  const brands = ['canopy', 'unstoppable-code'] as const;
  const builds = ['stable', 'internal', 'rc', 'dev'] as const;
  test('all eight pairs have distinct service AND account names at the same authority', async () => {
    const services = new Set<string>();
    const accounts = new Set<string>();
    let requests = 0;
    const run = jest.fn<Promise<unknown>, Parameters<KeychainNative['run']>>(
      () => Promise.resolve({ code: 'absent' }),
    );
    const load = jest.spyOn(process, 'dlopen').mockImplementation((module) => {
      Object.defineProperty(module, 'exports', {
        value: { fixture: false, run },
      });
    });
    try {
      for (const brandId of brands) {
        for (const build of builds) {
          const selected = {
            ...options,
            brandId,
            build,
            nativePath: '/missing/brand-build-isolation.node',
          };
          const port = createSecretProtectionServices(selected);
          expect(await port.readKeySlot(slot, call())).toEqual({
            kind: 'absent',
          });
          expect(run).toHaveBeenCalledTimes(++requests);
          const request = run.mock.calls.at(-1);
          expect(request?.[1]).toBe(`${brandId}.${build}.vault`);
          expect(request?.[2]).toBe(
            `${brandId}.${build}.vault/${options.authorityId}/${slot.name}`,
          );
          if (!request) throw new Error('No native request');
          services.add(request[1]);
          accounts.add(request[2]);
          const second = createSecretProtectionServices(selected);
          expect(await second.readKeySlot(slot, call())).toEqual({
            kind: 'absent',
          });
          expect(run).toHaveBeenCalledTimes(++requests);
          expect(run.mock.calls.at(-1)).toEqual(request);
        }
      }
      expect(services.size).toBe(8);
      expect(accounts.size).toBe(8);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });
  test.each(builds)(
    '%s loads the backend without a separate dev/signing gate',
    async (build) => {
      const run = jest.fn(() => Promise.resolve({ code: 'ok' }));
      const load = jest
        .spyOn(process, 'dlopen')
        .mockImplementation((module) => {
          Object.defineProperty(module, 'exports', {
            value: { fixture: false, run },
          });
        });
      try {
        const port = createSecretProtectionServices({
          ...options,
          build,
          nativePath: `/missing/${build}.node`,
        });
        expect(await port.status(call())).toEqual({ state: 'available' });
        expect(load).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
        const second = createSecretProtectionServices({
          ...options,
          build,
          nativePath: `/missing/${build}.node`,
        });
        expect(await second.status(call())).toEqual({ state: 'available' });
        expect(load).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(2);
      } finally {
        load.mockRestore();
      }
    },
  );
  test.each([
    { brandId: '' },
    { brandId: 'Canopy' },
    { brandId: 'other-brand' },
    { brandId: 'canopy\0' },
    { brandId: 'canopy\n' },
    { build: '' },
    { build: 'prod' },
    { build: 'development' },
    { build: 'stable/other' },
    { build: 'stable\0' },
    { build: 'stable\n' },
    { brandId: undefined },
    { build: undefined },
    { authorityId: 'a'.repeat(64) + '\n' },
    { authorityId: 'A'.repeat(64) },
    { authorityId: '' },
    { authorityId: 'a'.repeat(63) },
    { authorityId: 'a'.repeat(65) },
  ])('invalid brand/build rejects before backend loading: %p', (invalid) => {
    const load = jest.spyOn(process, 'dlopen');
    const loose = (value: object): unknown =>
      Reflect.apply(createSecretProtectionServices, undefined, [value]);
    try {
      expect(() => loose({ ...options, ...invalid })).toThrow(TypeError);
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });
});

describe('macOS key slots: coalesced OS unlock phase', () => {
  const allowed = (): { signal: AbortSignal; interaction: 'allowed' } => ({
    ...call(),
    interaction: 'allowed',
  });
  function lockedHarness(): {
    run: jest.Mock<Promise<unknown>, Parameters<KeychainNative['run']>>;
    make: () => PlatformSecretProtectionServices;
    port: PlatformSecretProtectionServices;
    answer: ReturnType<typeof held<unknown>>;
    started: Promise<void>;
  } {
    const answer = held<unknown>();
    const started = held<void>();
    let locked = true;
    const run = jest.fn<Promise<unknown>, Parameters<KeychainNative['run']>>(
      async (operation) => {
        if (operation === 'unlock') {
          started.resolve(undefined);
          const value = await answer.promise;
          if (
            typeof value === 'object' &&
            value !== null &&
            Reflect.get(value, 'code') === 'ok'
          )
            locked = false;
          return value;
        }
        if (operation === 'status') return { code: locked ? 'locked' : 'ok' };
        if (locked) return { code: 'locked' };
        return { code: operation === 'read' ? 'absent' : 'ok' };
      },
    );
    const make = (): PlatformSecretProtectionServices =>
      createDarwinSecretProtection(() => ({ run }), namespace);
    return { run, make, port: make(), answer, started: started.promise };
  }
  test.each(['read', 'create', 'replace', 'delete'] as const)(
    '%s can unlock, then run the slot operation with a final outcome',
    async (operation) => {
      const { port, answer, started, run } = lockedHarness();
      const work =
        operation === 'read'
          ? port.readKeySlot(slot, allowed())
          : operation === 'delete'
            ? port.deleteKeySlot(slot, allowed())
            : port.writeKeySlot(slot, new Uint8Array([1]), {
                ...allowed(),
                mode: operation,
              });
      await started;
      expect(run.mock.calls.map(([op]) => op)).toEqual([operation, 'unlock']);
      expect(run.mock.calls[1]?.[3].byteLength).toBe(0);
      answer.resolve({ code: 'ok' });
      expect(await work).toEqual({
        kind:
          operation === 'read'
            ? 'absent'
            : operation === 'delete'
              ? 'deleted'
              : 'written',
      });
      expect(run.mock.calls.map(([op]) => op)).toEqual([
        operation,
        'unlock',
        operation,
      ]);
    },
  );
  test.each(['locked', 'denied', 'unavailable', 'unknown'])(
    'unlock %s never becomes absence, a conflict or an uncertain mutation',
    async (code) => {
      const { port, answer, started, run } = lockedHarness();
      const work = port.writeKeySlot(slot, new Uint8Array([1]), {
        ...allowed(),
        mode: 'create',
      });
      await started;
      answer.resolve({ code });
      expect(await work).toEqual({
        kind: 'blocked',
        reason:
          code === 'locked' || code === 'denied' ? 'locked' : 'unavailable',
      });
      expect(run.mock.calls.map(([op]) => op)).toEqual(['create', 'unlock']);
      expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
    },
  );
  test('status bypasses an open dialog; queued never calls stay abortable and never reach native', async () => {
    const { port, answer, started, run, make } = lockedHarness();
    const control = new AbortController();
    const work = port.writeKeySlot(slot, new Uint8Array([9]), {
      ...allowed(),
      signal: control.signal,
      mode: 'replace',
    });
    await started;
    const other = make();
    expect(await other.status(call())).toEqual({
      state: 'locked',
      evidence: 'reported',
    });
    const queued = new AbortController();
    const waiting = other.readKeySlot(slot, {
      ...call(),
      signal: queued.signal,
    });
    const reason = new Error('queued');
    queued.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    const aborted = new Error('unlock abort');
    control.abort(aborted);
    await expect(work).rejects.toBe(aborted);
    expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
    expect(run.mock.calls.map(([op]) => op)).toEqual([
      'replace',
      'unlock',
      'status',
    ]);
    answer.resolve({ code: 'ok' });
    expect(await other.readKeySlot(slot, call())).toEqual({ kind: 'absent' });
    expect(run.mock.calls.filter(([op]) => op === 'replace')).toHaveLength(1);
  });
  test.each(['ok', 'locked'])(
    'concurrent allowed calls join one %s unlock even after the first caller aborts',
    async (code) => {
      const { port, make, answer, started, run } = lockedHarness();
      const control = new AbortController();
      const first = port.readKeySlot(slot, {
        ...allowed(),
        signal: control.signal,
      });
      await started;
      control.abort('abort');
      await expect(first).rejects.toBe('abort');
      const second = make().readKeySlot(slot, allowed());
      const third = make().deleteKeySlot(slot, allowed());
      answer.resolve({ code });
      expect(await second).toEqual(
        code === 'ok'
          ? { kind: 'absent' }
          : { kind: 'blocked', reason: 'locked' },
      );
      expect(await third).toEqual(
        code === 'ok'
          ? { kind: 'deleted' }
          : { kind: 'blocked', reason: 'locked' },
      );
      expect(run.mock.calls.filter(([op]) => op === 'unlock')).toHaveLength(1);
    },
  );
  test('an unlocked allowed mutation still awaits native completion on abort', async () => {
    const { port, run } = harness();
    const pending = held<unknown>();
    run.mockReturnValueOnce(pending.promise);
    const control = new AbortController();
    const work = port.writeKeySlot(slot, new Uint8Array([9]), {
      ...allowed(),
      signal: control.signal,
      mode: 'create',
    });
    await Promise.resolve();
    control.abort();
    pending.resolve({ code: 'ok' });
    expect(await work).toEqual({ kind: 'written' });
    expect(run.mock.calls.map(([op]) => op)).toEqual(['create']);
  });
  test.each(['ok', 'uncertain'])(
    'after unlock, phase-B cancellation preserves the completed %s mutation',
    async (code) => {
      const { port, answer, started, run } = lockedHarness();
      const mutation = held<unknown>();
      const mutationStarted = held<void>();
      const control = new AbortController();
      const work = port.writeKeySlot(slot, new Uint8Array([9]), {
        ...allowed(),
        signal: control.signal,
        mode: 'replace',
      });
      await started;
      run.mockImplementationOnce(() => {
        mutationStarted.resolve(undefined);
        return mutation.promise;
      });
      answer.resolve({ code: 'ok' });
      await mutationStarted.promise;
      let settled = false;
      void work.then(() => {
        settled = true;
      });
      control.abort();
      await Promise.resolve();
      expect(settled).toBe(false);
      mutation.resolve({ code });
      expect(await work).toEqual({
        kind: code === 'ok' ? 'written' : 'uncertain',
      });
      expect(run.mock.calls.map(([op]) => op)).toEqual([
        'replace',
        'unlock',
        'replace',
      ]);
      expect(run.mock.calls[2]?.[3]).toEqual(new Uint8Array([0]));
    },
  );
});

describe('Linux key slots: native phase ownership and closed results', () => {
  function linuxHarness(reply: unknown = { code: 'ok' }): {
    run: jest.Mock<Promise<unknown>, Parameters<SecretServiceNative['run']>>;
    port: PlatformSecretProtectionServices;
  } {
    const run = jest.fn<
      Promise<unknown>,
      Parameters<SecretServiceNative['run']>
    >(() => Promise.resolve(reply));
    return {
      run,
      port: createLinuxSecretProtection(() => ({ run }), namespace),
    };
  }

  test.each([
    'locked',
    'denied',
    'interaction_required',
    'unavailable',
    'unsupported_session',
  ])('%s never becomes absence or uncertainty', async (code) => {
    const { port } = linuxHarness({ code, diagnostic: 'secret path' });
    const blocked = {
      kind: 'blocked',
      reason: code === 'unsupported_session' ? 'unavailable' : code,
    };
    expect(await port.readKeySlot(slot, call())).toEqual(blocked);
    expect(
      await port.writeKeySlot(slot, new Uint8Array([1]), {
        ...call(),
        mode: 'create',
      }),
    ).toEqual(blocked);
    expect(await port.deleteKeySlot(slot, call())).toEqual(blocked);
    if (code === 'unsupported_session')
      expect(await port.status(call())).toEqual({
        state: 'unavailable',
        reason: 'unsupported_session',
      });
  });
  test.each(['', '-x', 'UPPER', '../x', 'x/y', 'x\n', 'x\0', 'x'.repeat(65)])(
    'invalid name %p never reaches native',
    async (name) => {
      const { port, run } = linuxHarness();
      await expect(port.readKeySlot({ name }, call())).rejects.toBeInstanceOf(
        TypeError,
      );
      await expect(
        port.writeKeySlot({ name }, new Uint8Array([1]), {
          ...call(),
          mode: 'create',
        }),
      ).rejects.toBeInstanceOf(TypeError);
      await expect(port.deleteKeySlot({ name }, call())).rejects.toBeInstanceOf(
        TypeError,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );
  test.each([0, 1025])(
    'invalid material size %i never reaches native',
    async (length) => {
      const { port, run } = linuxHarness();
      await expect(
        port.writeKeySlot(slot, new Uint8Array(length), {
          ...call(),
          mode: 'replace',
        }),
      ).rejects.toBeInstanceOf(TypeError);
      expect(run).not.toHaveBeenCalled();
    },
  );
  test.each([1, 1024])(
    'writes own and erase a %i-byte Buffer view',
    async (length) => {
      const { port, run } = linuxHarness();
      const answer = held<unknown>();
      run.mockReturnValueOnce(answer.promise);
      const input = Buffer.alloc(length + 2, 7).subarray(1, length + 1);
      const work = port.writeKeySlot(slot, input, {
        ...call(),
        mode: 'create',
      });
      input.fill(9);
      const owned = run.mock.calls[0]?.[3];
      expect(owned).toEqual(new Uint8Array(length).fill(7));
      answer.resolve({ code: 'ok' });
      expect(await work).toEqual({ kind: 'written' });
      expect(owned).toEqual(new Uint8Array(length));
      expect(input.every((byte) => byte === 9)).toBe(true);
    },
  );
  test.each([0, 1, 1024, 1025])(
    'reads copy and erase native material of length %i',
    async (length) => {
      const material = new Uint8Array(length).fill(8);
      const { port } = linuxHarness({ code: 'ok', material });
      const result = await port.readKeySlot(slot, call());
      expect(result).toEqual(
        length === 1 || length === 1024
          ? { kind: 'present', material: new Uint8Array(length).fill(8) }
          : { kind: 'corrupt' },
      );
      expect(material).toEqual(new Uint8Array(length));
    },
  );
  test('duplicate reads remain corrupt without cleanup', async () => {
    const { port, run } = linuxHarness({ code: 'corrupt' });
    expect(await port.readKeySlot(slot, call())).toEqual({ kind: 'corrupt' });
    expect(run.mock.calls.map(([op]) => op)).toEqual(['read']);
  });
  test('duplicate mutation refusal does not prevent authoritative corrupt reads', async () => {
    const { port, run } = linuxHarness({ code: 'corrupt' });
    expect(
      await port.writeKeySlot(slot, new Uint8Array([1]), {
        ...call(),
        mode: 'replace',
      }),
    ).toEqual({ kind: 'uncertain' });
    expect(await port.deleteKeySlot(slot, call())).toEqual({
      kind: 'uncertain',
    });
    expect(await port.readKeySlot(slot, call())).toEqual({ kind: 'corrupt' });
    expect(run.mock.calls.map(([op]) => op)).toEqual([
      'replace',
      'delete',
      'read',
    ]);
  });
  test('pre-abort never even loads the backend', async () => {
    const load = jest.fn();
    const port = createLinuxSecretProtection(load, namespace);
    const controller = new AbortController();
    const reason = new Error('pre-abort');
    controller.abort(reason);
    const aborted = { ...call(), signal: controller.signal };
    await expect(port.status(aborted)).rejects.toBe(reason);
    await expect(port.readKeySlot(slot, aborted)).rejects.toBe(reason);
    await expect(
      port.writeKeySlot(slot, new Uint8Array([1]), {
        ...aborted,
        mode: 'create',
      }),
    ).rejects.toBe(reason);
    await expect(port.deleteKeySlot(slot, aborted)).rejects.toBe(reason);
    expect(load).not.toHaveBeenCalled();
  });
  test.each(['create', 'replace', 'delete'] as const)(
    '%s abort drains native completion and forwards the real signal',
    async (operation) => {
      const { port, run } = linuxHarness();
      const answer = held<unknown>();
      run.mockReturnValueOnce(answer.promise);
      const controller = new AbortController();
      const active = {
        signal: controller.signal,
        interaction: 'allowed',
      } as const;
      const work =
        operation === 'delete'
          ? port.deleteKeySlot(slot, active)
          : port.writeKeySlot(slot, new Uint8Array([1]), {
              ...active,
              mode: operation,
            });
      let settled = false;
      void work.then(() => {
        settled = true;
      });
      controller.abort();
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(run.mock.calls[0]?.slice(4)).toEqual([
        'allowed',
        controller.signal,
      ]);
      answer.resolve({ code: 'ok' });
      expect(await work).toEqual({
        kind: operation === 'delete' ? 'deleted' : 'written',
      });
      expect(run).toHaveBeenCalledTimes(1);
    },
  );
  test('native prompt-abort rejection is preserved without another unlock or dismiss', async () => {
    const { port, run } = linuxHarness();
    const reason = new Error('unlock abort');
    run.mockImplementation(
      (_op, _service, _account, _bytes, _interaction, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(reason), {
            once: true,
          });
        }),
    );
    const controller = new AbortController();
    const work = port.writeKeySlot(slot, new Uint8Array([9]), {
      signal: controller.signal,
      interaction: 'allowed',
      mode: 'create',
    });
    controller.abort(reason);
    await expect(work).rejects.toBe(reason);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
    run.mockResolvedValue({ code: 'absent' });
    expect(await port.readKeySlot(slot, call())).toEqual({ kind: 'absent' });
  });
  test.each(['reply', 'throw'] as const)(
    'transport %s settles uncertain even on abort and latches every adapter sharing the binding',
    async (failure) => {
      const { port, run } = linuxHarness();
      const controller = new AbortController();
      run.mockImplementation(() => {
        controller.abort(new Error('abort'));
        return failure === 'throw'
          ? Promise.reject(new Error('sensitive transport detail'))
          : Promise.resolve({ code: 'uncertain' });
      });
      expect(
        await port.writeKeySlot(slot, new Uint8Array([7]), {
          ...call(),
          signal: controller.signal,
          mode: 'replace',
        }),
      ).toEqual({ kind: 'uncertain' });
      const other = createLinuxSecretProtection(() => ({ run }), namespace);
      expect(await other.status(call())).toEqual({
        state: 'unavailable',
        reason: 'backend_failed',
      });
      expect(await other.readKeySlot(slot, call())).toEqual({
        kind: 'blocked',
        reason: 'unavailable',
      });
      expect(await other.deleteKeySlot(slot, call())).toEqual({
        kind: 'blocked',
        reason: 'unavailable',
      });
      expect(
        await other.writeKeySlot(slot, new Uint8Array([8]), {
          ...call(),
          mode: 'create',
        }),
      ).toEqual({ kind: 'blocked', reason: 'unavailable' });
      expect(run).toHaveBeenCalledTimes(1);
    },
  );
  test('read transport exception is unavailable, never absence; later calls stay blocked', async () => {
    const { port, run } = linuxHarness();
    run.mockRejectedValueOnce(new Error('secret transport path'));
    expect(await port.readKeySlot(slot, call())).toEqual({
      kind: 'blocked',
      reason: 'unavailable',
    });
    expect(await port.status(call())).toEqual({
      state: 'unavailable',
      reason: 'backend_failed',
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('Linux key slots: trusted factory and V-3 identity', () => {
  test.each(
    (['create', 'replace', 'delete'] as const).flatMap((operation) =>
      (
        [
          'unrecognized native reply',
          'transport reply',
          'transport rejection',
        ] as const
      ).map((failure) => ({ operation, failure })),
    ),
  )(
    '$operation with $failure latches the cached factory binding',
    async ({ operation, failure }) => {
      const run = jest.fn<
        Promise<unknown>,
        Parameters<SecretServiceNative['run']>
      >(() =>
        failure === 'transport rejection'
          ? Promise.reject(new Error('sensitive native transport detail'))
          : Promise.resolve({
              code:
                failure === 'transport reply'
                  ? 'uncertain'
                  : 'future-transport-failure',
            }),
      );
      const load = jest
        .spyOn(process, 'dlopen')
        .mockImplementation((module) => {
          Object.defineProperty(module, 'exports', {
            value: { fixture: false, abi: 'linux-secret-service-v1', run },
          });
        });
      const make = (): PlatformSecretProtectionServices =>
        createSecretProtectionServices({
          ...options,
          os: 'linux',
          nativePath: `/missing/ambiguous-${operation}-${failure}.node`,
        });
      try {
        const port = make();
        const outcome =
          operation === 'delete'
            ? await port.deleteKeySlot(slot, call())
            : await port.writeKeySlot(slot, new Uint8Array([7]), {
                ...call(),
                mode: operation,
              });
        expect(outcome).toEqual({ kind: 'uncertain' });
        run.mockResolvedValue({ code: 'ok' });
        const other = make();
        for (const adapter of [port, other]) {
          expect(await adapter.status(call())).toEqual({
            state: 'unavailable',
            reason: 'backend_failed',
          });
          expect(await adapter.readKeySlot(slot, call())).toEqual({
            kind: 'blocked',
            reason: 'unavailable',
          });
          for (const mode of ['create', 'replace'] as const)
            expect(
              await adapter.writeKeySlot(slot, new Uint8Array([8]), {
                ...call(),
                mode,
              }),
            ).toEqual({ kind: 'blocked', reason: 'unavailable' });
          expect(await adapter.deleteKeySlot(slot, call())).toEqual({
            kind: 'blocked',
            reason: 'unavailable',
          });
        }
        expect(load).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
      } finally {
        load.mockRestore();
      }
    },
  );
  test('cached factory adapters leave prompt and queued abort phases with native', async () => {
    const reason = new Error('native unlock abort');
    const run = jest.fn<
      Promise<unknown>,
      Parameters<SecretServiceNative['run']>
    >(
      (_op, _service, _account, _bytes, _interaction, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', (): void => reject(reason), {
            once: true,
          });
        }),
    );
    const load = jest.spyOn(process, 'dlopen').mockImplementation((module) => {
      Object.defineProperty(module, 'exports', {
        value: { fixture: false, abi: 'linux-secret-service-v1', run },
      });
    });
    const make = (): PlatformSecretProtectionServices =>
      createSecretProtectionServices({
        ...options,
        os: 'linux',
        nativePath: '/missing/native-phase-owner.node',
      });
    const head = new AbortController();
    const queued = new AbortController();
    let headSettled = false;
    try {
      const first = make().writeKeySlot(slot, new Uint8Array([9]), {
        signal: head.signal,
        interaction: 'allowed',
        mode: 'create',
      });
      const firstRejection = expect(first).rejects.toBe(reason);
      void first.then(
        (): void => {
          headSettled = true;
        },
        (): void => {
          headSettled = true;
        },
      );
      const second = make().readKeySlot(slot, {
        signal: queued.signal,
        interaction: 'never',
      });
      expect(run.mock.calls.map(([op]) => op)).toEqual(['create', 'read']);
      expect(run.mock.calls.map((args) => args[5])).toEqual([
        head.signal,
        queued.signal,
      ]);
      queued.abort(reason);
      await expect(second).rejects.toBe(reason);
      expect(headSettled).toBe(false);
      head.abort(reason);
      await firstRejection;
      expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
      run.mockResolvedValue({ code: 'absent' });
      expect(await make().readKeySlot(slot, call())).toEqual({
        kind: 'absent',
      });
      expect(load).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      head.abort(reason);
      queued.abort(reason);
      load.mockRestore();
    }
  });
  test.each([
    { fixture: true, abi: 'linux-secret-service-v1' },
    { fixture: false },
    { fixture: false, abi: 'other-backend' },
  ])('refuses a fixture or incompatible ABI: %p', async (properties) => {
    const run = jest.fn();
    const load = jest.spyOn(process, 'dlopen').mockImplementation((module) => {
      Object.defineProperty(module, 'exports', {
        value: { ...properties, run },
      });
    });
    try {
      const port = createSecretProtectionServices({
        ...options,
        os: 'linux',
        nativePath: `/missing/refused-${JSON.stringify(properties)}.node`,
      });
      expect(port.backend).toBe('linux_secret_service');
      expect(await port.status(call())).toEqual({
        state: 'unavailable',
        reason: 'backend_failed',
      });
      expect(await port.readKeySlot(slot, call())).toEqual({
        kind: 'blocked',
        reason: 'unavailable',
      });
      expect(run).not.toHaveBeenCalled();
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });
  test.each<Partial<SecretProtectionOptions>>([
    { authorityId: undefined },
    { nativePath: 'relative.node' },
  ])(
    'refuses incomplete host composition without loading: %p',
    async (overrides) => {
      const load = jest.spyOn(process, 'dlopen');
      try {
        const port = createSecretProtectionServices({
          ...options,
          os: 'linux',
          ...overrides,
        });
        expect(await port.status(call())).toEqual({
          state: 'unavailable',
          reason:
            overrides.authorityId === undefined && !overrides.nativePath
              ? 'authority_unavailable'
              : 'backend_failed',
        });
        expect(load).not.toHaveBeenCalled();
      } finally {
        load.mockRestore();
      }
    },
  );
  test('all eight brand/build pairs are distinct; data-root and addon location do not select storage identity', async () => {
    const run = jest.fn<
      Promise<unknown>,
      Parameters<SecretServiceNative['run']>
    >(() => Promise.resolve({ code: 'absent' }));
    const load = jest.spyOn(process, 'dlopen').mockImplementation((module) => {
      Object.defineProperty(module, 'exports', {
        value: { fixture: false, abi: 'linux-secret-service-v1', run },
      });
    });
    const services = new Set<string>();
    const accounts = new Set<string>();
    try {
      for (const brandId of ['canopy', 'unstoppable-code']) {
        for (const build of ['stable', 'internal', 'rc', 'dev'] as const) {
          for (const root of ['/first/data', '/moved/data']) {
            const port = createSecretProtectionServices({
              ...options,
              os: 'linux',
              brandId,
              build,
              nativePath: `${root}/secret.node`,
            });
            expect(port.backend).toBe('linux_secret_service');
            expect(await port.readKeySlot(slot, call())).toEqual({
              kind: 'absent',
            });
            const request = run.mock.calls.at(-1);
            expect(request?.[1]).toBe(`${brandId}.${build}.vault`);
            expect(request?.[2]).toBe(
              `${brandId}.${build}.vault/${namespace.authorityId}/${slot.name}`,
            );
            if (!request) throw new Error('No native request');
            services.add(request[1]);
            accounts.add(request[2]);
          }
        }
      }
      expect(services.size).toBe(8);
      expect(accounts.size).toBe(8);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      load.mockRestore();
    }
  });
});

describe('native owner closure', () => {
  it('uses one run edge across more than 4096 completed native calls', async () => {
    const witness = createWindowsClosureWitness();
    await witness.run(async () => {
      const owner = createNativeProtectionLifetime();
      const backend = { run: jest.fn(() => Promise.resolve({ code: 'ok' })) };
      const port = createDarwinSecretProtection(
        () => backend,
        namespace,
        'backend_failed',
        owner,
      );
      for (let callIndex = 0; callIndex < 4_100; callIndex++)
        await port.status(call());
      owner.closeAdmission();
      expect(await owner.drain(new AbortController().signal)).toBe(true);
      expect(await owner.drain(new AbortController().signal)).toBe(true);
      expect(backend.run).toHaveBeenCalledTimes(4_100);
      expect(() => owner.admit()).toThrow();
    });
    const report = witness.finalize();
    expect(report).toMatchObject({ started: 1, pending: 0, unsafe: false });
    expect(witness.accepts(report)).toBe(true);
  });

  it('waits for raw status after its public abort, and never upgrades expired closure', async () => {
    const witness = createWindowsClosureWitness();
    await witness.run(async () => {
      const owner = createNativeProtectionLifetime();
      const raw = held<unknown>();
      const entered = held<void>();
      const port = createDarwinSecretProtection(
        () => ({
          run: (): Promise<unknown> => {
            entered.resolve();
            return raw.promise;
          },
        }),
        namespace,
        'backend_failed',
        owner,
      );
      const caller = new AbortController();
      const status = port.status({ signal: caller.signal });
      await entered.promise;
      caller.abort();
      await expect(status).rejects.toThrow();
      const deadline = new AbortController();
      const draining = owner.drain(deadline.signal);
      deadline.abort();
      expect(await draining).toBe(false);
      raw.resolve({ code: 'ok' });
      await Promise.resolve();
      expect(await owner.drain(new AbortController().signal)).toBe(false);
    });
    expect(witness.accepts(witness.finalize())).toBe(false);
  });

  it('drains queued abort cleanup and submitted mutation before confirming', async () => {
    const witness = createWindowsClosureWitness();
    await witness.run(async () => {
      const owner = createNativeProtectionLifetime();
      const mutation = held<unknown>();
      const entered = held<void>();
      let submitted: Uint8Array | undefined;
      const backend: KeychainNative = {
        run: async (_op, _service, _account, bytes) => {
          submitted = bytes;
          entered.resolve();
          return mutation.promise;
        },
      };
      const port = createDarwinSecretProtection(
        () => backend,
        namespace,
        'backend_failed',
        owner,
      );
      const first = port.writeKeySlot(slot, new Uint8Array([19]), {
        ...call(),
        mode: 'create',
      });
      await entered.promise;
      const queuedSignal = new AbortController();
      const queued = port.writeKeySlot(slot, new Uint8Array([23]), {
        signal: queuedSignal.signal,
        interaction: 'never',
        mode: 'replace',
      });
      queuedSignal.abort();
      await expect(queued).rejects.toThrow();
      owner.closeAdmission();
      let drained = false;
      const draining = owner.drain(new AbortController().signal).then((ok) => {
        drained = ok;
        return ok;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      mutation.resolve({ code: 'ok' });
      await expect(first).resolves.toEqual({ kind: 'written' });
      expect(await draining).toBe(true);
      expect(submitted).toEqual(new Uint8Array([0]));
    });
    expect(witness.accepts(witness.finalize())).toBe(true);
  });
});

it('refuses local native closure after cross-context use, even without a Windows receipt', async () => {
  const witness = createWindowsClosureWitness();
  let drainOutside = (): Promise<boolean> => Promise.resolve(true);
  await witness.run(() => {
    const owner = createNativeProtectionLifetime();
    drainOutside = (): Promise<boolean> =>
      owner.drain(new AbortController().signal);
  });
  expect(await drainOutside()).toBe(false);
  expect(witness.accepts(witness.finalize())).toBe(false);
});

// CAN-10781: the server key-file backend, its install-time selection and
// owner composition. Desktop composition is unchanged; the key file itself
// is POSIX only.
function nativeOwnerSeam(): {
  native: jest.Mock<NativeSecretProtectionOwner, [unknown]>;
  owner: NativeSecretProtectionOwner;
  drain: jest.Mock<Promise<boolean>, [AbortSignal]>;
} {
  const drain = jest.fn<Promise<boolean>, [AbortSignal]>(() =>
    Promise.resolve(true),
  );
  const owner: NativeSecretProtectionOwner = {
    services: Promise.resolve(null),
    failure: Promise.resolve(null),
    closeAdmission: jest.fn(),
    drain,
  };
  return {
    native: jest.fn<NativeSecretProtectionOwner, [unknown]>(() => owner),
    owner,
    drain,
  };
}

const serverIdentity = {
  brandId: 'canopy',
  build: 'stable' as const,
  authorityId: namespace.authorityId,
  canonicalDataRoot: '/data',
  supervision: { inspectProcess: jest.fn() },
};

describe('server key file: selection and desktop composition', () => {
  const neverUsed = {
    permissions: jest.fn(),
    syncDirectory: jest.fn(),
  };

  test.each(['darwin', 'win32'])(
    '%s is exactly the native owner, reads nothing, and never writes a selection',
    async (os) => {
      expect(hasServerSecretProtection(os)).toBe(false);
      const { native, owner } = nativeOwnerSeam();
      const options = {
        ...serverIdentity,
        os,
        secureFiles: neverUsed,
        secureDataRoot: '/no/such/secure',
      };
      expect(createSecretProtectionOwner(options, { native })).toBe(owner);
      const { secureDataRoot, ...expected } = options;
      expect(secureDataRoot).toBe('/no/such/secure');
      expect(native).toHaveBeenCalledWith(expected);
      expect(
        await readSecretProtectionSelection({
          os,
          secureDataRoot: '/no/such/secure',
          secureFiles: neverUsed,
        }),
      ).toEqual({ kind: 'default' });
      for (const choice of ['native', 'server_file'] as const)
        expect(
          await writeSecretProtectionSelection({
            os,
            secureDataRoot: '/no/such/secure',
            secureFiles: neverUsed,
            choice,
          }),
        ).toEqual({ kind: 'unsupported' });
      expect(neverUsed.permissions).not.toHaveBeenCalled();
      expect(neverUsed.syncDirectory).not.toHaveBeenCalled();
      const secureRoot = jest.fn(() => '/no/such/secure');
      expect(
        serverSecretProtectionSandboxDeniedReadPaths({
          os,
          secureDataRoot: secureRoot,
        }),
      ).toEqual([]);
      expect(secureRoot).not.toHaveBeenCalled();
    },
  );
});

if (process.platform !== 'win32')
  describe('server key file: POSIX storage', () => {
    let root = '';
    let secure = '';
    const files = (
      options: Parameters<typeof createSecureFileServices>[1] = {},
    ): ReturnType<typeof createSecureFileServices> =>
      createSecureFileServices('linux', options);
    const keyFile = (
      overrides: Partial<
        Parameters<typeof createKeyFileSecretProtection>[0]
      > = {},
    ): PlatformSecretProtectionServices =>
      createKeyFileSecretProtection({
        secureDataRoot: secure,
        namespace,
        secureFiles: files(),
        ...overrides,
      });
    const keyPath = (): string =>
      join(serverKeyFileFolder(secure), `${slot.name}.key`);
    const kek = new Uint8Array(32).fill(7);
    const blocked = { kind: 'blocked', reason: 'unavailable' };

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'can10781-')));
      secure = join(root, 'secure-storage');
      await mkdir(secure, { mode: 0o700 });
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    runSecretProtectionConformance(
      { describe, it: (name, body) => test(name, body, 30_000) },
      () => ({ port: keyFile(), prompts: (): number => 0 }),
      { withFaults: false, slotPrefix: 'server-file' },
    );

    test('creates a 0700 folder and a 0600 file under a narrow umask, bound to its namespace', async () => {
      const umask = process.umask(0o277);
      try {
        expect(
          await keyFile().writeKeySlot(slot, kek, {
            ...call(),
            mode: 'create',
          }),
        ).toEqual({ kind: 'written' });
      } finally {
        process.umask(umask);
      }
      expect((await stat(serverKeyFileFolder(secure))).mode & 0o7777).toBe(
        0o700,
      );
      expect((await stat(keyPath())).mode & 0o7777).toBe(0o600);
      expect(await keyFile().readKeySlot(slot, call())).toEqual({
        kind: 'present',
        material: kek,
      });
      for (const other of [
        { ...namespace, authorityId: 'b'.repeat(64) },
        { ...namespace, service: 'canopy.dev.vault' },
      ])
        expect(
          await keyFile({ namespace: other }).readKeySlot(slot, call()),
        ).toEqual({ kind: 'corrupt' });
    });

    test('malformed files read corrupt, never present or absent', async () => {
      await keyFile().writeKeySlot(slot, kek, { ...call(), mode: 'create' });
      const good = await readFile(keyPath());
      const flipped = Buffer.from(good);
      flipped[60] = 255 - (flipped[60] ?? 0);
      for (const bytes of [
        good.subarray(0, good.byteLength - 1),
        flipped,
        Buffer.alloc(0),
        Buffer.alloc(4096, 1),
      ]) {
        await rm(keyPath());
        await writeFile(keyPath(), bytes, { mode: 0o600 });
        expect(await keyFile().readKeySlot(slot, call())).toEqual({
          kind: 'corrupt',
        });
      }
    });

    test('refuses a broad folder or file, links and a foreign owner without repair', async () => {
      await keyFile().writeKeySlot(slot, kek, { ...call(), mode: 'create' });
      const folder = serverKeyFileFolder(secure);
      await chmod(keyPath(), 0o644);
      expect(await keyFile().readKeySlot(slot, call())).toEqual(blocked);
      expect((await stat(keyPath())).mode & 0o777).toBe(0o644);
      // Unreadable to its owner: a wrong mode, not a backend denial.
      await chmod(keyPath(), 0o000);
      expect(await keyFile().readKeySlot(slot, call())).toEqual(blocked);
      await chmod(keyPath(), 0o600);
      await chmod(folder, 0o755);
      expect(await keyFile().readKeySlot(slot, call())).toEqual(blocked);
      expect(await keyFile().status(call())).toEqual({
        state: 'unavailable',
        reason: 'backend_failed',
      });
      expect((await stat(folder)).mode & 0o777).toBe(0o755);
      await chmod(folder, 0o700);
      await link(keyPath(), join(root, 'second'));
      expect(await keyFile().readKeySlot(slot, call())).toEqual(blocked);
      await rm(join(root, 'second'));
      // A foreign owner on the file alone: the folder check must pass.
      const real = files();
      const foreign = files({ getuid: () => (process.getuid?.() ?? 0) + 1 });
      const checked: [string, string][] = [];
      const ownedFolder = {
        ...real,
        permissions: async (
          request: Parameters<typeof real.permissions>[0],
        ): ReturnType<typeof real.permissions> => {
          const result = await (
            request.kind === 'file' ? foreign : real
          ).permissions(request);
          checked.push([request.kind, result.state]);
          return result;
        },
      };
      expect(
        await keyFile({ secureFiles: ownedFolder }).readKeySlot(slot, call()),
      ).toEqual(blocked);
      expect(checked).toEqual([
        ['directory', 'private'],
        ['file', expect.not.stringMatching(/^private$/)],
      ]);
      const planted = join(root, 'planted.key');
      await writeFile(planted, await readFile(keyPath()), { mode: 0o600 });
      await rm(keyPath());
      await symlink(planted, keyPath());
      expect(await keyFile().readKeySlot(slot, call())).toEqual(blocked);
    });

    test('a failure after the exclusive create removes the file and reports failed', async () => {
      const real = files();
      let syncs = 0;
      const secureFiles = {
        permissions: (
          request: Parameters<typeof real.permissions>[0],
        ): ReturnType<typeof real.permissions> => real.permissions(request),
        syncDirectory: async (
          target: string,
        ): ReturnType<typeof real.syncDirectory> => {
          // The first sync publishes the new folder, the second the key.
          if (++syncs === 2) throw new Error('sync failed');
          return real.syncDirectory(target);
        },
      };
      expect(
        await keyFile({ secureFiles }).writeKeySlot(slot, kek, {
          ...call(),
          mode: 'create',
        }),
      ).toEqual({ kind: 'failed' });
      expect(await readdir(serverKeyFileFolder(secure))).toEqual([]);
      // The retry finds the folder; it still syncs its entry, then the key.
      const synced: string[] = [];
      const recording = {
        ...real,
        syncDirectory: (
          target: string,
        ): ReturnType<typeof real.syncDirectory> => {
          synced.push(target);
          return real.syncDirectory(target);
        },
      };
      expect(
        await keyFile({ secureFiles: recording }).writeKeySlot(slot, kek, {
          ...call(),
          mode: 'create',
        }),
      ).toEqual({ kind: 'written' });
      expect(synced).toEqual([secure, serverKeyFileFolder(secure)]);
    });

    test('a key left behind by a failed sync never reads present on that port', async () => {
      const real = files();
      const aside = join(serverKeyFileFolder(secure), 'aside');
      let syncs = 0;
      const secureFiles = {
        permissions: (
          request: Parameters<typeof real.permissions>[0],
        ): ReturnType<typeof real.permissions> => real.permissions(request),
        syncDirectory: async (
          target: string,
        ): ReturnType<typeof real.syncDirectory> => {
          syncs += 1;
          if (syncs === 2) {
            // The key's sync fails; a folder in its place fails the unlink,
            // even as root.
            await rename(keyPath(), aside);
            await mkdir(keyPath());
            throw new Error('sync failed');
          }
          if (syncs === 3) {
            await rm(keyPath(), { recursive: true });
            await rename(aside, keyPath());
          }
          return real.syncDirectory(target);
        },
      };
      const port = keyFile({ secureFiles });
      expect(
        await port.writeKeySlot(slot, kek, { ...call(), mode: 'create' }),
      ).toEqual({ kind: 'uncertain' });
      // store-init's confirm read: blocked, so no header is committed.
      expect(await port.readKeySlot(slot, call())).toEqual(blocked);
      expect(await port.readKeySlot(slot, call())).toEqual(blocked);
      // A new process reads whatever survived.
      expect(await keyFile().readKeySlot(slot, call())).toEqual({
        kind: 'present',
        material: kek,
      });
      expect(
        await port.writeKeySlot(slot, kek, { ...call(), mode: 'replace' }),
      ).toEqual({ kind: 'written' });
      expect(await port.readKeySlot(slot, call())).toEqual({
        kind: 'present',
        material: kek,
      });
    });

    test('without an authority it touches no file', async () => {
      const port = keyFile({ namespace: undefined });
      expect(await port.status(call())).toEqual({
        state: 'unavailable',
        reason: 'authority_unavailable',
      });
      expect(await port.readKeySlot(slot, call())).toEqual(blocked);
      expect(
        await port.writeKeySlot(slot, kek, { ...call(), mode: 'create' }),
      ).toEqual(blocked);
      await expect(lstat(serverKeyFileFolder(secure))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    test('the selection is write-once, published whole, and anything unexpected is invalid', async () => {
      const options = {
        os: 'linux',
        secureDataRoot: secure,
        secureFiles: files(),
      };
      const path = secretProtectionSelectionPath(secure);
      const write = (
        choice: 'native' | 'server_file' = 'server_file',
        secureFiles = options.secureFiles,
      ): ReturnType<typeof writeSecretProtectionSelection> =>
        writeSecretProtectionSelection({ ...options, secureFiles, choice });
      const plant = async (content: string): Promise<void> => {
        await writeFile(path, content, { mode: 0o600 });
        await chmod(path, 0o600);
      };
      expect(await readSecretProtectionSelection(options)).toEqual({
        kind: 'default',
      });
      // A selection this build does not know, perhaps a newer build's, is
      // never replaced.
      for (const content of [
        '[]',
        '{"version":1,"protection":"server_tpm2"}',
        '{"version":2,"protection":"server_file"}',
        '{"version":1,"protection":"server_file","extra":1}',
      ]) {
        await plant(content);
        expect(await readSecretProtectionSelection(options)).toEqual({
          kind: 'invalid',
        });
        expect(await write()).toEqual({ kind: 'conflict' });
        expect(await readFile(path, 'utf8')).toBe(content);
        await rm(path);
      }
      // A file an interrupted write cut short still reads invalid (the
      // daemon fails closed), and a retry of the install replaces it. A
      // crashed attempt's temporary file does not block it either.
      const stray = join(secure, '.vault-protection.json.0123456789abcdef.tmp');
      await writeFile(stray, '{"ver', { mode: 0o600 });
      for (const content of [
        '',
        '{',
        '{"version":1,"protection":"serv',
        '\0\0',
      ]) {
        await plant(content);
        expect(await readSecretProtectionSelection(options)).toEqual({
          kind: 'invalid',
        });
        expect(await write()).toEqual({ kind: 'written' });
        expect(await readSecretProtectionSelection(options)).toEqual({
          kind: 'selected',
          choice: 'server_file',
        });
        await rm(path);
      }
      // A publish whose folder sync fails rejects. A retry finds the renamed
      // file and answers unchanged only once both folders are synced.
      const real = files();
      let fail = true;
      const synced: string[] = [];
      const failing = {
        ...real,
        syncDirectory: async (
          directory: string,
        ): ReturnType<typeof real.syncDirectory> => {
          synced.push(directory);
          if (fail && directory === secure) throw new Error('EIO');
          return real.syncDirectory(directory);
        },
      };
      await expect(write('server_file', failing)).rejects.toThrow();
      expect(await readFile(path, 'utf8')).toContain('server_file');
      synced.length = 0;
      await expect(write('server_file', failing)).rejects.toThrow();
      expect(synced).toEqual([dirname(secure), secure]);
      fail = false;
      synced.length = 0;
      expect(await write('server_file', failing)).toEqual({
        kind: 'unchanged',
      });
      expect(synced).toEqual([dirname(secure), secure]);
      await rm(path);

      expect(await write()).toEqual({ kind: 'written' });
      expect((await stat(path)).mode & 0o7777).toBe(0o600);
      expect((await stat(path)).nlink).toBe(1);
      expect(await write()).toEqual({ kind: 'unchanged' });
      expect(await write('native')).toEqual({ kind: 'conflict' });
      expect(
        (await readdir(secure)).filter(
          (name) =>
            name.startsWith('.vault-protection.json.') &&
            name !== basename(stray),
        ),
      ).toEqual([]);
      // Not private or linked twice: refused, and never replaced.
      await chmod(path, 0o644);
      expect(await readSecretProtectionSelection(options)).toEqual({
        kind: 'invalid',
      });
      expect(await write()).toEqual({ kind: 'conflict' });
      await chmod(path, 0o600);
      await rm(path);
      await plant('{');
      await link(path, join(root, 'second-link'));
      expect(await write()).toEqual({ kind: 'conflict' });
      expect(await readFile(path, 'utf8')).toBe('{');
    });

    test('Linux composes the identical native call without a selection, and the key file with one', async () => {
      expect(hasServerSecretProtection('linux')).toBe(true);
      const { native, drain } = nativeOwnerSeam();
      const options = {
        ...serverIdentity,
        os: 'linux',
        secureFiles: files(),
        secureDataRoot: secure,
      };
      const desktop = createSecretProtectionOwner(options, { native });
      expect(await desktop.services).toBeNull();
      const { secureDataRoot, ...expected } = options;
      expect(secureDataRoot).toBe(secure);
      expect(native).toHaveBeenCalledTimes(1);
      expect(native.mock.calls[0]?.[0]).toEqual(expected);
      expect(await desktop.drain(new AbortController().signal)).toBe(true);
      expect(drain).toHaveBeenCalledTimes(1);

      await writeSecretProtectionSelection({
        os: 'linux',
        secureDataRoot: secure,
        secureFiles: files(),
        choice: 'server_file',
      });
      const server = createSecretProtectionOwner(options, { native });
      const services = await server.services;
      expect(await server.failure).toBeNull();
      expect(services?.backend).toBe('server_file');
      expect(native).toHaveBeenCalledTimes(1);
      expect(await server.drain(new AbortController().signal)).toBe(true);
      await expect(services?.status(call())).rejects.toThrow();

      await rm(secretProtectionSelectionPath(secure));
      await writeFile(secretProtectionSelectionPath(secure), '[]', {
        mode: 0o600,
      });
      const invalid = createSecretProtectionOwner(options, { native });
      expect(await invalid.services).toBeNull();
      expect(await invalid.failure).toBe('owner_failed');
      expect(native).toHaveBeenCalledTimes(1);
      expect(
        serverSecretProtectionSandboxDeniedReadPaths({
          os: 'linux',
          secureDataRoot: () => secure,
        }),
      ).toEqual([serverKeyFileFolder(secure)]);
    });
  });
