import { createSecretProtectionServices } from './fixtures/authorized-native-loader';
import type {
  PlatformKeySlotCallOptions,
  PlatformSecretProtectionServices,
} from '@canopy/core-runtime';
import { createDarwinSecretProtection } from '../secret-protection/darwin';
import { createLinuxSecretProtection } from '../secret-protection/linux';
import { createWindowsSecretProtection } from '../secret-protection/win32';
import { createNativeProtectionLifetime } from '../secret-protection/lifetime';
import { createWindowsClosureWitness } from '../supervision/windows-closure';
import {
  chmod,
  link,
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
import { setImmediate as tick } from 'node:timers/promises';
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
import { serverSecretProtectionSandboxDeniedReadPaths } from '../secret-protection/server';

type Port = PlatformSecretProtectionServices;
type Run = jest.Mock<Promise<unknown>, unknown[]>;
type Load = () => { run: Run };
type System = 'macOS' | 'Linux' | 'Windows';
type Operation = 'read' | 'create' | 'replace' | 'delete';

const authorityId = 'a'.repeat(64);
const namespace = { service: 'canopy.stable.vault', authorityId };
const principalSid = 'S-1-5-21-1-2-3-1001';
const slot = { name: 'vault-test' };
const systems = ['macOS', 'Linux', 'Windows'] as const;
const operations = ['read', 'create', 'replace', 'delete'] as const;
const unavailable = { kind: 'blocked', reason: 'unavailable' };
const failed = { state: 'unavailable', reason: 'backend_failed' };
const uncertain = { kind: 'uncertain' };

const adapters: Record<System, (load: Load) => Port> = {
  macOS: (load) => createDarwinSecretProtection(load, namespace),
  Linux: (load) => createLinuxSecretProtection(load, namespace),
  Windows: (load) =>
    createWindowsSecretProtection(load, { prefix: 'canopy/', principalSid }),
};

const call = (
  signal = new AbortController().signal,
  interaction: 'never' | 'allowed' = 'never',
): PlatformKeySlotCallOptions => ({ signal, interaction });

const act = (
  port: Port,
  operation: Operation,
  options = call(),
  material = new Uint8Array([1]),
  target = slot,
): Promise<object> =>
  operation === 'read'
    ? port.readKeySlot(target, options)
    : operation === 'delete'
      ? port.deleteKeySlot(target, options)
      : port.writeKeySlot(target, material, { ...options, mode: operation });

const done = (operation: Operation): object => ({
  kind:
    operation === 'read'
      ? 'absent'
      : operation === 'delete'
        ? 'deleted'
        : 'written',
});

function trap(): object {
  return Object.defineProperty({}, 'code', {
    get: () => {
      throw new Error('ran');
    },
  });
}

function harness(
  system: System,
  reply: unknown = { code: 'ok' },
): { port: Port; run: Run; load: jest.Mock } {
  const run: Run = jest.fn<Promise<unknown>, unknown[]>(() =>
    reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
  );
  const load = jest.fn(() => ({ run }));
  return { port: adapters[system](load), run, load };
}

const blocked = (reason: string): object => ({ kind: 'blocked', reason });
const brief = (outcome: object): string => Object.values(outcome).join(' ');
const broken = 'unavailable backend_failed';
it.each<[string | object | null, string, string, string, string]>([
  ['ok', 'available', 'corrupt', 'written', 'deleted'],
  ['absent', broken, 'absent', 'uncertain', 'absent'],
  ['corrupt', broken, 'corrupt', 'uncertain', 'uncertain'],
  ['failed', broken, 'blocked unavailable', 'failed', 'uncertain'],
  ['conflict', broken, 'blocked unavailable', 'conflict', 'uncertain'],
  ...['future', new Error('secret path'), null, { code: 5 }, trap()].map(
    (reply): [string | object | null, string, string, string, string] => [
      reply,
      typeof reply === 'string' || reply instanceof Error ? broken : '',
      'blocked unavailable',
      'uncertain',
      'uncertain',
    ],
  ),
  ...[
    ['locked', 'locked reported', 'blocked locked'],
    ['denied', 'denied', 'blocked denied'],
    ['interaction_required', 'unknown', 'blocked interaction_required'],
    ['unavailable', broken, 'blocked unavailable'],
    [
      'unsupported_session',
      'unavailable unsupported_session',
      'blocked unavailable',
    ],
  ].map(
    ([code = '', status = '', refusal = '']): [
      string,
      string,
      string,
      string,
      string,
    ] => [code, status, refusal, refusal, refusal],
  ),
])(
  'a key store answering %p never invents a missing or saved key, or leaks details',
  async (answer, status, read, write, remove) => {
    const reply =
      typeof answer === 'string' ? { code: answer, raw: 'secret' } : answer;
    for (const system of systems) {
      const state = await harness(system, reply).port.status(call());
      const outcomes = [system, brief(state)];
      for (const operation of operations)
        outcomes.push(brief(await act(harness(system, reply).port, operation)));
      const unread = system === 'Windows' ? 'unknown' : broken;
      expect(outcomes).toEqual([
        system,
        status || unread,
        read,
        write,
        write,
        remove,
      ]);
    }
  },
);

describe.each(systems)('%s key slots', (system) => {
  it('hands out its own copy of a key and wipes what the addon returned', async () => {
    for (const size of [0, 1, 1024, 1025]) {
      const material = Buffer.alloc(size, 8);
      const { port } = harness(system, { code: 'ok', material });
      expect(await act(port, 'read')).toEqual(
        size === 1 || size === 1024
          ? { kind: 'present', material: new Uint8Array(size).fill(8) }
          : { kind: 'corrupt' },
      );
      expect(material.every((byte) => byte === 0)).toBe(true);
    }
    const material = Buffer.from([8]);
    const refused = harness(system, { code: 'denied', material });
    expect(await act(refused.port, 'read')).toEqual(blocked('denied'));
    expect(material[0]).toBe(0);
  });

  it('refuses unsafe names, sizes and options, and cancelled calls, before the key store', async () => {
    const { port, load } = harness(system);
    for (const name of [
      '',
      '-x',
      'UPPER',
      '../x',
      'x/y',
      'x\n',
      'x\0',
      'x'.repeat(65),
    ])
      for (const operation of operations)
        await expect(
          act(port, operation, call(), new Uint8Array([1]), { name }),
        ).rejects.toBeInstanceOf(TypeError);
    for (const size of [0, 1025])
      await expect(
        act(port, 'create', call(), new Uint8Array(size)),
      ).rejects.toBeInstanceOf(TypeError);
    const loose: {
      readKeySlot(...args: unknown[]): Promise<unknown>;
      writeKeySlot(...args: unknown[]): Promise<unknown>;
      deleteKeySlot(...args: unknown[]): Promise<unknown>;
    } = port;
    const ask = { ...call(), interaction: 'ask', mode: 'create' };
    for (const attempt of [
      (): Promise<unknown> => loose.readKeySlot(slot, ask),
      (): Promise<unknown> =>
        loose.writeKeySlot(slot, new Uint8Array([1]), ask),
      (): Promise<unknown> => loose.deleteKeySlot(slot, ask),
      (): Promise<unknown> =>
        loose.writeKeySlot(slot, new Uint8Array([1]), {
          ...call(),
          mode: 'upsert',
        }),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(TypeError);
    const cancelled = call(AbortSignal.abort('cancelled'));
    await expect(port.status(cancelled)).rejects.toBe('cancelled');
    for (const operation of operations)
      await expect(act(port, operation, cancelled)).rejects.toBe('cancelled');
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ['create', 'ok'],
    ['replace', 'uncertain'],
    ['delete', 'ok'],
  ] as const)(
    'a %s cancelled midway still reports what the key store did (%s)',
    async (operation, code) => {
      const { port, run } = harness(system);
      const started = Promise.withResolvers<unknown[]>();
      const answer = Promise.withResolvers<unknown>();
      run.mockImplementation((...args) => {
        started.resolve(args);
        return answer.promise;
      });
      const control = new AbortController();
      const input = Buffer.alloc(1026, 7).subarray(1, 1025);
      const work = act(port, operation, call(control.signal, 'allowed'), input);
      input.fill(9);
      const args = await started.promise;
      const sent = operation === 'delete' ? 0 : 1024;
      expect(args[3]).toEqual(new Uint8Array(sent).fill(7));
      control.abort();
      expect(await Promise.race([work, tick('waiting')])).toBe('waiting');
      if (system === 'Linux')
        expect(args.slice(4)).toEqual(['allowed', control.signal]);
      if (system === 'Windows') expect(args[5]).toEqual(Uint32Array.of(1));
      answer.resolve({ code });
      expect(await work).toEqual(code === 'ok' ? done(operation) : uncertain);
      expect(args[3]).toEqual(new Uint8Array(sent));
      expect(input.every((byte) => byte === 9)).toBe(true);
    },
  );
});

it.each(['macOS', 'Windows'] as const)(
  '%s runs one key-store call at a time and never starts a cancelled one',
  async (system) => {
    const { port, run } = harness(system);
    const answer = Promise.withResolvers<unknown>();
    run.mockReturnValueOnce(answer.promise);
    const first = act(port, 'read');
    await tick();
    const control = new AbortController();
    const cancelled = act(port, 'create', call(control.signal));
    const input = new Uint8Array([7]);
    const queued = act(port, 'replace', call(), input);
    input.fill(9);
    control.abort('cancelled');
    await expect(cancelled).rejects.toBe('cancelled');
    expect(run).toHaveBeenCalledTimes(1);
    let sent: unknown;
    run.mockImplementationOnce((...args) => {
      sent = structuredClone(args[3]);
      return Promise.resolve({ code: 'ok' });
    });
    answer.resolve({ code: 'absent' });
    expect(await first).toEqual({ kind: 'absent' });
    expect(await queued).toEqual({ kind: 'written' });
    expect(sent).toEqual(new Uint8Array([7]));
    expect(run.mock.calls.map(([operation]) => operation)).toEqual([
      'read',
      'replace',
    ]);
  },
);

describe('macOS Keychain unlock prompt', () => {
  function locked(): {
    run: Run;
    port: Port;
    other: Port;
    prompt: PromiseWithResolvers<void>;
    answer: PromiseWithResolvers<string>;
    asked: () => unknown[];
    retried: jest.Mock;
  } {
    const prompt = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const retried = jest.fn();
    let open = false;
    const run: Run = jest.fn<Promise<unknown>, unknown[]>(async (operation) => {
      if (operation === 'unlock') {
        prompt.resolve();
        const code = await answer.promise;
        open = code === 'ok';
        return { code };
      }
      if (!open) return { code: 'locked' };
      retried();
      await tick();
      return { code: operation === 'read' ? 'absent' : 'ok' };
    });
    return {
      run,
      port: adapters.macOS(() => ({ run })),
      other: adapters.macOS(() => ({ run })),
      prompt,
      answer,
      asked: () => run.mock.calls.map(([operation]) => operation),
      retried,
    };
  }

  it.each(operations)(
    'asks to unlock, then finishes the %s even if cancelled by then',
    async (operation) => {
      const { port, prompt, answer, asked, retried, run } = locked();
      const control = new AbortController();
      const work = act(port, operation, call(control.signal, 'allowed'));
      await prompt.promise;
      retried.mockImplementation(() => control.abort());
      answer.resolve('ok');
      expect(await work).toEqual(done(operation));
      expect(asked()).toEqual([operation, 'unlock', operation]);
      expect(run.mock.calls[2]?.[3]).not.toContain(1);
    },
  );

  it.each([
    ['locked', 'locked'],
    ['denied', 'locked'],
    ['interaction_required', 'interaction_required'],
    ['unavailable', 'unavailable'],
    ['unknown', 'unavailable'],
  ])('a prompt answered %s blocks the save', async (code, reason) => {
    const { port, prompt, answer, asked, run } = locked();
    const work = act(port, 'create', call(undefined, 'allowed'));
    await prompt.promise;
    answer.resolve(code);
    expect(await work).toEqual(blocked(reason));
    expect(asked()).toEqual(['create', 'unlock']);
    expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
  });

  it('keeps status and cancelling responsive while the prompt is open', async () => {
    const { port, other, prompt, answer, asked, run } = locked();
    const control = new AbortController();
    const work = act(port, 'replace', call(control.signal, 'allowed'));
    await prompt.promise;
    expect(await other.status(call())).toEqual({
      state: 'locked',
      evidence: 'reported',
    });
    const queued = new AbortController();
    const waiting = act(other, 'read', call(queued.signal));
    queued.abort('queued');
    await expect(waiting).rejects.toBe('queued');
    control.abort('prompt');
    await expect(work).rejects.toBe('prompt');
    expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
    answer.resolve('ok');
    expect(await act(other, 'read')).toEqual({ kind: 'absent' });
    expect(asked()).toEqual(['replace', 'unlock', 'status', 'read']);
  });

  it.each(['ok', 'locked'])(
    'shows one prompt for everyone waiting, even after the first leaves (%s)',
    async (code) => {
      const { port, other, prompt, answer, asked } = locked();
      const control = new AbortController();
      const first = act(port, 'read', call(control.signal, 'allowed'));
      await prompt.promise;
      control.abort('left');
      await expect(first).rejects.toBe('left');
      const rest = (['read', 'delete'] as const).map((operation) =>
        act(other, operation, call(undefined, 'allowed')),
      );
      answer.resolve(code);
      expect(await Promise.all(rest)).toEqual(
        code === 'ok'
          ? [done('read'), done('delete')]
          : [blocked('locked'), blocked('locked')],
      );
      expect(asked().filter((asking) => asking === 'unlock')).toHaveLength(1);
    },
  );
});

const hosts = {
  darwin: { backend: 'macos_keychain', abi: undefined },
  linux: {
    backend: 'linux_secret_service',
    abi: 'linux-secret-service-v1',
  },
  win32: {
    backend: 'windows_credential_manager',
    abi: 'windows-credential-v1',
  },
} as const;
const hostNames = ['darwin', 'linux', 'win32'] as const;
const compose = (options: object): Port =>
  createSecretProtectionServices({
    os: 'darwin',
    nativePath: '/missing/addon.node',
    brandId: 'canopy',
    build: 'stable',
    authorityId,
    windowsPrincipalSid: principalSid,
    applicationId: 'com.canopy.dev',
    ...options,
  });
function installAddon(exports: object): jest.SpyInstance {
  return jest.spyOn(process, 'dlopen').mockImplementation((module) => {
    Object.defineProperty(module, 'exports', { value: exports });
  });
}
afterEach(() => jest.spyOn(process, 'dlopen').mockRestore());

describe('Linux Secret Service', () => {
  const linux = (run: Run, name: string): (() => Port) => {
    installAddon({ fixture: false, abi: hosts.linux.abi, run });
    return () => compose({ os: 'linux', nativePath: `/linux/${name}.node` });
  };

  it.each<[Operation, unknown]>([
    ['create', { code: 'uncertain' }],
    ['replace', new Error('sensitive transport detail')],
    ['delete', { code: 'future-transport-failure' }],
    ['read', new Error('sensitive transport detail')],
  ])(
    'stops using the key store everywhere once a %s may still land',
    async (operation, reply) => {
      const control = new AbortController();
      const run: Run = jest.fn<Promise<unknown>, unknown[]>(() => {
        control.abort();
        return reply instanceof Error
          ? Promise.reject(reply)
          : Promise.resolve(reply);
      });
      const make = linux(run, `latch-${operation}`);
      const port = make();
      expect(await act(port, operation, call(control.signal))).toEqual(
        operation === 'read' ? unavailable : uncertain,
      );
      run.mockResolvedValue({ code: 'ok' });
      for (const adapter of [port, make()]) {
        expect(await adapter.status(call())).toEqual(failed);
        for (const next of operations)
          expect(await act(adapter, next)).toEqual(unavailable);
      }
      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps reporting a duplicated key as corrupt after refusing to change it', async () => {
    const { port } = harness('Linux', { code: 'corrupt' });
    for (const operation of ['replace', 'delete'] as const)
      expect(await act(port, operation)).toEqual(uncertain);
    expect(await act(port, 'read')).toEqual({ kind: 'corrupt' });
  });

  it('lets each caller cancel its own unlock prompt and carries on afterwards', async () => {
    const run: Run = jest.fn<Promise<unknown>, unknown[]>(async (...args) => {
      const signal = args[5];
      await new Promise<void>((resolve) => {
        if (signal instanceof AbortSignal)
          signal.addEventListener('abort', () => resolve());
      });
      if (signal instanceof AbortSignal) signal.throwIfAborted();
    });
    const make = linux(run, 'prompts');
    const head = new AbortController();
    const second = new AbortController();
    const saving = act(make(), 'create', call(head.signal, 'allowed'));
    const reading = act(make(), 'read', call(second.signal));
    second.abort('second');
    await expect(reading).rejects.toBe('second');
    expect(await Promise.race([saving, tick('waiting')])).toBe('waiting');
    head.abort('head');
    await expect(saving).rejects.toBe('head');
    expect(run.mock.calls[0]?.[3]).toEqual(new Uint8Array([0]));
    run.mockResolvedValue({ code: 'absent' });
    expect(await act(make(), 'read')).toEqual({ kind: 'absent' });
  });
});

describe.each(hostNames)('%s key store identity', (os) => {
  const { backend, abi } = hosts[os];

  it('keeps every brand and build apart, wherever the data or addon lives', async () => {
    const run: Run = jest.fn<Promise<unknown>, unknown[]>(() =>
      Promise.resolve({ code: 'absent' }),
    );
    installAddon({ fixture: false, abi, run });
    for (const brandId of ['canopy', 'unstoppable-code'])
      for (const build of ['stable', 'internal', 'rc', 'dev'])
        for (const root of ['/first', '/moved']) {
          const port = compose({
            os,
            brandId,
            build,
            nativePath: `${root}/identity.node`,
          });
          expect(port.backend).toBe(backend);
          expect(await act(port, 'read')).toEqual({ kind: 'absent' });
          const service = `${brandId}.${build}.vault`;
          const request = run.mock.calls.at(-1) ?? [];
          if (os === 'win32')
            expect([request[1], request[4]]).toEqual([
              `canopy.vault.v1/${brandId}/${build}/${authorityId}/${slot.name}`,
              principalSid,
            ]);
          else
            expect(request.slice(1, 3)).toEqual([
              service,
              `${service}/${authorityId}/${slot.name}`,
            ]);
        }
  });

  it('refuses a test addon or one built for something else', async () => {
    const run = jest.fn();
    for (const [index, metadata] of [
      { fixture: true, abi },
      ...(abi ? [{ fixture: false }, { fixture: false, abi: 'other' }] : []),
    ].entries()) {
      installAddon({ ...metadata, run });
      const port = compose({ os, nativePath: `/refused/${index}.node` });
      expect(await port.status(call())).toEqual(failed);
      expect(await act(port, 'read')).toEqual(unavailable);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('is unavailable, with no fallback, until the host is fully identified', async () => {
    const load = jest.spyOn(process, 'dlopen');
    const unidentified = {
      state: 'unavailable',
      reason: 'authority_unavailable',
    };
    for (const [missing, status] of [
      [{ authorityId: undefined }, unidentified],
      [{ nativePath: 'relative.node' }, failed],
      ...(os === 'win32'
        ? ([
            [{ windowsPrincipalSid: undefined }, unidentified],
            [{ brandId: undefined }, unidentified],
            [{ build: undefined }, unidentified],
            [{ os: 'freebsd' }, { state: 'unavailable', reason: 'no_backend' }],
          ] as const)
        : []),
    ] as const) {
      const port = compose({ os, ...missing });
      expect(await port.status(call())).toEqual(status);
      expect(await act(port, 'read')).toEqual(unavailable);
    }
    for (const invalid of [
      { brandId: '' },
      { brandId: 'Canopy' },
      { brandId: 'x/evil' },
      { brandId: 'canopy\n' },
      { build: '' },
      { build: 'prod' },
      { build: 'stable\0' },
      { authorityId: '' },
      { authorityId: '../root' },
      { authorityId: `${authorityId}\n` },
      { authorityId: 'A'.repeat(64) },
      { authorityId: 'a'.repeat(63) },
      { authorityId: 'a'.repeat(65) },
      ...(os === 'win32'
        ? [{ windowsPrincipalSid: 'S-1-05' }, { applicationId: 'x/evil' }]
        : [{ brandId: undefined }, { build: undefined }]),
    ])
      expect(() => compose({ os, ...invalid })).toThrow(TypeError);
    expect(load).not.toHaveBeenCalled();
  });
});

describe('closing the key store', () => {
  const never = (): AbortSignal => new AbortController().signal;
  async function closing(
    body: (
      port: Port,
      run: Run,
      owner: ReturnType<typeof createNativeProtectionLifetime>,
    ) => Promise<void>,
  ): Promise<{ started: number; accepted: boolean }> {
    const witness = createWindowsClosureWitness();
    await witness.run(async () => {
      const owner = createNativeProtectionLifetime();
      const run: Run = jest.fn<Promise<unknown>, unknown[]>(() =>
        Promise.resolve({ code: 'ok' }),
      );
      await body(
        createDarwinSecretProtection(
          () => ({ run }),
          namespace,
          'backend_failed',
          owner,
        ),
        run,
        owner,
      );
    });
    const report = witness.finalize();
    return { started: report.started, accepted: witness.accepts(report) };
  }

  it('waits for a save already sent, wipes it, and admits nothing more', async () => {
    const closed = await closing(async (port, run, owner) => {
      for (let count = 0; count < 5; count++) await port.status(call());
      const answer = Promise.withResolvers<unknown>();
      run.mockReturnValueOnce(answer.promise);
      const saving = act(port, 'create');
      await tick();
      const control = new AbortController();
      const queued = act(port, 'replace', call(control.signal));
      control.abort('queued');
      await expect(queued).rejects.toBe('queued');
      const draining = owner.drain(never());
      expect(await Promise.race([draining, tick('waiting')])).toBe('waiting');
      answer.resolve({ code: 'ok' });
      expect(await saving).toEqual({ kind: 'written' });
      expect(await draining).toBe(true);
      expect(run.mock.lastCall?.[3]).toEqual(new Uint8Array([0]));
      expect(() => owner.admit()).toThrow();
      expect(await owner.drain(never())).toBe(true);
    });
    expect(closed).toEqual({ started: 1, accepted: true });
  });

  it('never confirms once the deadline passed with a call still inside', async () => {
    const closed = await closing(async (port, run, owner) => {
      const answer = Promise.withResolvers<unknown>();
      run.mockReturnValueOnce(answer.promise);
      const control = new AbortController();
      const status = port.status(call(control.signal));
      await tick();
      control.abort('left');
      await expect(status).rejects.toBe('left');
      const deadline = new AbortController();
      const draining = owner.drain(deadline.signal);
      deadline.abort();
      expect(await draining).toBe(false);
      answer.resolve({ code: 'ok' });
      await tick();
      expect(await owner.drain(never())).toBe(false);
    });
    expect(closed.accepted).toBe(false);
  });

  it('never confirms a close asked for by another run', async () => {
    let drain = (): Promise<boolean> => Promise.resolve(true);
    const witness = createWindowsClosureWitness();
    await witness.run(() => {
      const owner = createNativeProtectionLifetime();
      drain = (): Promise<boolean> => owner.drain(never());
    });
    expect(await drain()).toBe(false);
    expect(witness.accepts(witness.finalize())).toBe(false);
  });
});

function ownerOptions(
  os: string,
  secureDataRoot: string,
  secureFiles: Parameters<typeof createSecretProtectionOwner>[0]['secureFiles'],
): Parameters<typeof createSecretProtectionOwner>[0] {
  return {
    brandId: 'canopy',
    build: 'stable',
    authorityId,
    canonicalDataRoot: '/data',
    supervision: { inspectProcess: jest.fn() },
    os,
    secureFiles,
    secureDataRoot,
  };
}
function nativeOwner(): NativeSecretProtectionOwner {
  return {
    services: Promise.resolve(null),
    failure: Promise.resolve(null),
    closeAdmission: jest.fn(),
    drain: jest.fn(() => Promise.resolve(true)),
  };
}

it.each(['darwin', 'win32'])(
  '%s always uses the system key store, never a key file',
  async (os) => {
    const secureFiles = { permissions: jest.fn(), syncDirectory: jest.fn() };
    const options = ownerOptions(os, '/no/such/secure', secureFiles);
    const owner = nativeOwner();
    const native = jest.fn(() => owner);
    expect(createSecretProtectionOwner(options, { native })).toBe(owner);
    const { secureDataRoot, ...expected } = options;
    expect(native).toHaveBeenCalledWith(expected);
    const selection = { os, secureDataRoot, secureFiles };
    expect(await readSecretProtectionSelection(selection)).toEqual({
      kind: 'default',
    });
    for (const choice of ['native', 'server_file'] as const)
      expect(
        await writeSecretProtectionSelection({ ...selection, choice }),
      ).toEqual({ kind: 'unsupported' });
    expect(
      serverSecretProtectionSandboxDeniedReadPaths({
        os,
        secureDataRoot: () => secureDataRoot,
      }),
    ).toEqual([]);
    expect(secureFiles.permissions).not.toHaveBeenCalled();
  },
);

if (process.platform !== 'win32')
  describe('key file on a Linux server', () => {
    let root = '';
    let secure = '';
    let folder = '';
    let keyPath = '';
    const kek = new Uint8Array(32).fill(7);
    const present = { kind: 'present', material: kek };
    const real = createSecureFileServices('linux');
    type Files = Pick<typeof real, 'permissions' | 'syncDirectory'>;
    const keyFile = (
      overrides: Partial<
        Parameters<typeof createKeyFileSecretProtection>[0]
      > = {},
    ): Port =>
      createKeyFileSecretProtection({
        secureDataRoot: secure,
        namespace,
        secureFiles: real,
        ...overrides,
      });
    const save = (
      port = keyFile(),
      mode: 'create' | 'replace' = 'create',
    ): Promise<unknown> => act(port, mode, call(), kek);
    const read = (port = keyFile()): Promise<unknown> => act(port, 'read');
    const syncing = (
      before: (directory: string) => void | Promise<void>,
    ): Files => ({
      permissions: (request) => real.permissions(request),
      syncDirectory: async (directory) => {
        await before(directory);
        return real.syncDirectory(directory);
      },
    });
    const mode = async (path: string): Promise<number> =>
      (await stat(path)).mode & 0o7777;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'key-file-')));
      secure = join(root, 'secure-storage');
      folder = serverKeyFileFolder(secure);
      keyPath = join(folder, `${slot.name}.key`);
      await mkdir(secure, { mode: 0o700 });
    });
    afterEach(() => rm(root, { recursive: true, force: true }));

    runSecretProtectionConformance(
      { describe, it: (name, body) => test(name, body, 30_000) },
      () => ({ port: keyFile(), prompts: (): number => 0 }),
      { withFaults: false, slotPrefix: 'server-file' },
    );

    it('is private whatever the umask, and unusable by another brand or authority', async () => {
      const umask = process.umask(0o277);
      try {
        expect(await save()).toEqual({ kind: 'written' });
      } finally {
        process.umask(umask);
      }
      expect([await mode(folder), await mode(keyPath)]).toEqual([0o700, 0o600]);
      expect(await read()).toEqual(present);
      for (const other of [
        { ...namespace, authorityId: 'b'.repeat(64) },
        { ...namespace, service: 'canopy.dev.vault' },
      ])
        expect(await read(keyFile({ namespace: other }))).toEqual({
          kind: 'corrupt',
        });
    });

    it('reports a damaged file as corrupt, never as present or missing', async () => {
      await save();
      const good = await readFile(keyPath);
      const flipped = Buffer.from(good);
      flipped[60] = 255 - (flipped[60] ?? 0);
      for (const bytes of [
        good.subarray(0, -1),
        flipped,
        Buffer.alloc(0),
        Buffer.alloc(4096, 1),
      ]) {
        await writeFile(keyPath, bytes);
        expect(await read()).toEqual({ kind: 'corrupt' });
      }
    });

    it('refuses a file or folder others could reach, own or swap, and does not repair it', async () => {
      await save();
      for (const wrong of [0o644, 0o000]) {
        await chmod(keyPath, wrong);
        expect(await read()).toEqual(unavailable);
        expect(await mode(keyPath)).toBe(wrong);
      }
      await chmod(keyPath, 0o600);
      await chmod(folder, 0o755);
      expect(await read()).toEqual(unavailable);
      expect(await keyFile().status(call())).toEqual(failed);
      expect(await mode(folder)).toBe(0o755);
      await chmod(folder, 0o700);
      await link(keyPath, join(root, 'second'));
      expect(await read()).toEqual(unavailable);
      await rm(join(root, 'second'));
      expect(await read()).toEqual(present);
      const foreign = createSecureFileServices('linux', {
        getuid: () => (process.getuid?.() ?? 0) + 1,
      });
      const secureFiles: Files = {
        ...real,
        permissions: (request) =>
          (request.kind === 'file' ? foreign : real).permissions(request),
      };
      expect(await read(keyFile({ secureFiles }))).toEqual(unavailable);
      await rename(keyPath, join(root, 'planted'));
      await symlink(join(root, 'planted'), keyPath);
      expect(await read()).toEqual(unavailable);
    });

    it('leaves nothing behind when a new key cannot be made durable', async () => {
      const synced: string[] = [];
      let fail = true;
      const secureFiles = syncing((directory) => {
        synced.push(directory);
        if (fail && directory === folder) throw new Error('sync failed');
      });
      expect(await save(keyFile({ secureFiles }))).toEqual({
        kind: 'failed',
      });
      expect(await readdir(folder)).toEqual([]);
      fail = false;
      synced.length = 0;
      expect(await save(keyFile({ secureFiles }))).toEqual({
        kind: 'written',
      });
      expect(synced).toEqual([secure, folder]);
    });

    it('does not trust a key whose failed save could not be undone, until it is saved again', async () => {
      const aside = join(folder, 'aside');
      let syncs = 0;
      const secureFiles = syncing(async () => {
        syncs += 1;
        if (syncs === 2) {
          await rename(keyPath, aside);
          await mkdir(keyPath);
          throw new Error('sync failed');
        }
        if (syncs === 3) {
          await rm(keyPath, { recursive: true });
          await rename(aside, keyPath);
        }
      });
      const port = keyFile({ secureFiles });
      expect(await save(port)).toEqual(uncertain);
      expect(await read(port)).toEqual(unavailable);
      expect(await read(port)).toEqual(unavailable);
      expect(await read()).toEqual(present);
      expect(await save(port, 'replace')).toEqual({ kind: 'written' });
      expect(await read(port)).toEqual(present);
    });

    it('touches no file until the host has an authority', async () => {
      const port = keyFile({ namespace: undefined });
      expect(await port.status(call())).toEqual({
        state: 'unavailable',
        reason: 'authority_unavailable',
      });
      expect([await read(port), await save(port)]).toEqual([
        unavailable,
        unavailable,
      ]);
      expect(await readdir(secure)).toEqual([]);
    });

    describe('choosing where the key lives', () => {
      let path = '';
      const chosen = (): ReturnType<typeof readSecretProtectionSelection> =>
        readSecretProtectionSelection({
          os: 'linux',
          secureDataRoot: secure,
          secureFiles: real,
        });
      const choose = (
        choice: 'native' | 'server_file' = 'server_file',
        secureFiles: Files = real,
      ): ReturnType<typeof writeSecretProtectionSelection> =>
        writeSecretProtectionSelection({
          os: 'linux',
          secureDataRoot: secure,
          secureFiles,
          choice,
        });
      beforeEach(() => {
        path = secretProtectionSelectionPath(secure);
      });

      it('is made once, stays private, and is not changed or guessed', async () => {
        expect(await chosen()).toEqual({ kind: 'default' });
        expect(await choose()).toEqual({ kind: 'written' });
        expect(await chosen()).toEqual({
          kind: 'selected',
          choice: 'server_file',
        });
        const file = await stat(path);
        expect([file.mode & 0o7777, file.nlink]).toEqual([0o600, 1]);
        expect(await choose()).toEqual({ kind: 'unchanged' });
        expect(await choose('native')).toEqual({ kind: 'conflict' });
        expect(await readdir(secure)).toEqual([basename(path)]);
        await chmod(path, 0o644);
        expect(await chosen()).toEqual({ kind: 'invalid' });
        expect(await choose()).toEqual({ kind: 'conflict' });
      });

      it('keeps a choice it does not understand, and replaces only one cut short', async () => {
        const plant = (content: string): Promise<void> =>
          writeFile(path, content, { mode: 0o600 });
        for (const content of [
          '[]',
          '{"version":1,"protection":"server_tpm2"}',
          '{"version":2,"protection":"server_file"}',
          '{"version":1,"protection":"server_file","extra":1}',
        ]) {
          await plant(content);
          expect(await chosen()).toEqual({ kind: 'invalid' });
          expect(await choose()).toEqual({ kind: 'conflict' });
          expect(await readFile(path, 'utf8')).toBe(content);
        }
        await writeFile(`${path}.0123456789abcdef.tmp`, '{"ver');
        for (const content of ['', '{"version":1,"protection":"serv', '\0']) {
          await plant(content);
          expect(await chosen()).toEqual({ kind: 'invalid' });
          expect(await choose()).toEqual({ kind: 'written' });
        }
        await plant('{');
        await link(path, join(root, 'second'));
        expect(await choose()).toEqual({ kind: 'conflict' });
        expect(await readFile(path, 'utf8')).toBe('{');
      });

      it('is not confirmed until it is durable', async () => {
        let fail = true;
        const synced: string[] = [];
        const files = syncing((directory) => {
          synced.push(directory);
          if (fail && directory === secure) throw new Error('EIO');
        });
        for (let attempt = 0; attempt < 2; attempt++)
          await expect(choose('server_file', files)).rejects.toThrow();
        fail = false;
        synced.length = 0;
        expect(await choose('server_file', files)).toEqual({
          kind: 'unchanged',
        });
        expect(synced).toEqual([dirname(secure), secure]);
      });

      it('uses the system key store by default, the key file once chosen, and nothing if damaged', async () => {
        const options = ownerOptions('linux', secure, real);
        const drain = jest.fn(() => Promise.resolve(true));
        const owner = { ...nativeOwner(), drain };
        const native = jest.fn(() => owner);
        const open = (): NativeSecretProtectionOwner =>
          createSecretProtectionOwner(options, { native });
        const signal = new AbortController().signal;
        const desktop = open();
        expect(await desktop.services).toBeNull();
        const { secureDataRoot, ...expected } = options;
        expect(native.mock.calls).toEqual([[expected]]);
        expect(await desktop.drain(signal)).toBe(true);
        expect(drain).toHaveBeenCalledTimes(1);

        await choose();
        const server = open();
        const services = await server.services;
        expect(await server.failure).toBeNull();
        expect(services?.backend).toBe('server_file');
        expect(await server.drain(signal)).toBe(true);
        await expect(services?.status(call())).rejects.toThrow();

        await writeFile(path, '[]');
        const invalid = open();
        expect(await invalid.services).toBeNull();
        expect(await invalid.failure).toBe('owner_failed');
        expect(native).toHaveBeenCalledTimes(1);
        expect(
          serverSecretProtectionSandboxDeniedReadPaths({
            os: 'linux',
            secureDataRoot: () => secureDataRoot,
          }),
        ).toEqual([folder]);
      });
    });
  });
