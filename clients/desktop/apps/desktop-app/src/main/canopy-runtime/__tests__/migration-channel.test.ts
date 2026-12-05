import {
  migrationFirstFrame,
  type MigrationByteChannel,
} from '@canopy/core-transport/node/migration-channel';
import {
  ELECTRON_MIGRATION_ROLE,
  createElectronMigrationLaunch,
  type ElectronMigrationDeviceKey,
} from '../migration-channel';
import type {
  OwnedChildServices,
  PeerIdentityServices,
} from '@canopy/core-platform';
import * as platform from '@canopy/core-platform';
import {
  createRuntimeProfileGraph,
  defineRuntimeModule,
} from '@canopy/core-runtime';
import { CORE_MIGRATION_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  createCanopyObligationRegistry,
  serveCanopyControlStream,
  type CanopyControlStreamSession,
} from '@canopy/core-runtime/node';
import {
  encodeMigrationFrame,
  migrationDaemonRequirement,
  migrationOfferFrame,
  parseMigrationLauncherFrame,
  REMOTE_CONTROL_DEVICE_KEY_SLOT,
  type MigrationDaemonExpectation,
  type MigrationLauncherFrame,
  type MigrationWireFrame,
} from '@canopy/core-runtime/node/vault';

function bytePair(
  onRead: (bytes: Uint8Array) => void = () => undefined,
): [MigrationByteChannel, MigrationByteChannel] {
  const queues: Uint8Array[][] = [[], []];
  const readers: (() => void)[] = [
    (): void => undefined,
    (): void => undefined,
  ];
  let closed = false;
  const make = (at: number): MigrationByteChannel => ({
    read: (signal): Promise<Uint8Array | null> => {
      signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        let settled = false;
        const abort = (): void => {
          settled = true;
          readers[at] = (): void => undefined;
          reject(
            signal?.reason instanceof Error
              ? signal.reason
              : new Error('cancelled', { cause: signal?.reason }),
          );
        };
        signal?.addEventListener('abort', abort, { once: true });
        const deliver = (): void => {
          if (settled || (!queues[at].length && !closed)) return;
          settled = true;
          readers[at] = (): void => undefined;
          signal?.removeEventListener('abort', abort);
          const bytes = queues[at].length
            ? Buffer.concat(queues[at].splice(0))
            : null;
          if (bytes) onRead(bytes);
          resolve(bytes);
        };
        readers[at] = deliver;
        // SOCK_STREAM does not preserve write boundaries.
        setImmediate(deliver);
      });
    },
    write: (bytes, signal): Promise<void> => {
      signal?.throwIfAborted();
      if (closed) throw new Error('closed');
      queues[1 - at].push(Uint8Array.from(bytes));
      setImmediate(() => readers[1 - at]());
      return Promise.resolve();
    },
    close: (): void => {
      if (closed) return;
      closed = true;
      setImmediate(() => {
        readers[0]();
        readers[1]();
      });
    },
  });
  return [make(0), make(1)];
}

it.each([
  'committed',
  'startup-aborted',
  'child-exited',
  'rollback',
  'auth-refused',
] as const)(
  'owns the authenticated channel for the %s lifecycle',
  async (lifecycle) => {
    const coalesced: Uint8Array[] = [];
    const [daemon, launcher] = bytePair((bytes) => {
      const prelude = Buffer.from('canopy-migration-channel-v1\n');
      if (
        bytes.length > prelude.length &&
        Buffer.from(bytes).subarray(0, prelude.length).equals(prelude)
      )
        coalesced.push(bytes);
    });
    const closed = jest.spyOn(launcher, 'close');
    const expected: MigrationDaemonExpectation = {
      teamId: 'ABCDE12345',
      identifier: 'com.example.daemon',
      binding: { kind: 'cdhash', cdhash: 'a'.repeat(40) },
    };
    const token = { pid: 42, pidversion: 7 };
    const capture = jest.spyOn(platform, 'peerCaptureFor').mockReturnValue({
      os: 'darwin',
      spawned: { ...token, unreaped: true },
      peer: {
        kind: 'captured',
        token,
        codeToken: token,
        signing: {
          teamId: expected.teamId,
          identifier: expected.identifier,
          buildId: null,
          codeFlags: 0x10000,
          cdhash: 'a'.repeat(40),
        },
        requirement: {
          text: migrationDaemonRequirement(expected),
          satisfied: true,
        },
        staticCheck: 'not-run',
      },
    });
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        authorityId: 'authority',
        runtimeId: 'runtime',
        hostId: 'host',
      },
      modules: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1000,
    });
    await runtime.start();
    const obligations = createCanopyObligationRegistry();
    const auth = { secret: 'a'.repeat(64), dataRootHash: 'b'.repeat(64) };
    const stop = new AbortController();
    const serving = new Promise<CanopyControlStreamSession>((resolve) => {
      // Pipeline a real D3 challenge with the prelude to force both peers
      // to retain coalesced bytes; reads still wait for prelude validation.
      const framing = migrationFirstFrame(
        daemon,
        'daemon',
        () => true,
        AbortSignal.timeout(2000),
      );
      resolve(
        serveCanopyControlStream({
          stream: {
            signal: new AbortController().signal,
            read: async (options) => (await framing).read(options?.signal),
            write: (bytes) => daemon.write(bytes),
            close: (): Promise<void> => {
              daemon.close();
              return Promise.resolve();
            },
          },
          auth,
          dispatcher: runtime.dispatcher,
          operations: runtime.operations,
          caller: {
            principalId: 'launcher',
            clientInstanceId: 'launcher',
            authorityId: 'authority',
            interfaceKind: 'daemon',
            grants: ['core.runtime.read'],
          },
          obligations,
          buildVersion: '1',
        }),
      );
    });
    void serving.catch(() => undefined);
    let exit = (): void => undefined;
    const child = {
      pid: token.pid,
      exited: new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => {
          exit = (): void => resolve({ code: 0, signal: null });
        },
      ),
      commit: jest.fn(),
      terminate: jest.fn((): Promise<void> => Promise.resolve()),
    };
    const adapter = createElectronMigrationLaunch({
      enabled: true,
      children: {
        spawn: jest.fn(),
        spawnWithChannel: (): ReturnType<
          OwnedChildServices['spawnWithChannel']
        > => Promise.resolve({ child, channel: launcher }),
      },
      peerIdentity: {
        claimLauncherChannel: jest.fn(),
        captureLauncherEvidence: jest.fn(),
        captureDaemonEvidence: () => ({
          ok: true,
          evidence: { role: 'daemon', ...token },
        }),
      },
      expected,
    });
    if (!adapter) throw new Error('adapter missing');
    try {
      const pending = adapter.spawn(
        {
          executable: '/test/daemon',
          args: ['--migration-channel'],
          environment: {},
        },
        lifecycle === 'auth-refused'
          ? { ...auth, secret: 'wrong-secret' }
          : auth,
        stop.signal,
      );
      if (lifecycle === 'auth-refused') {
        await expect(pending).rejects.toThrow();
      } else {
        const launched = await pending;
        expect(obligations.size).toBe(1);
        if (lifecycle === 'rollback') {
          await launched.terminate(stop.signal);
        } else if (lifecycle === 'startup-aborted') {
          stop.abort();
        } else {
          launched.commit(stop.signal);
          expect(child.commit).toHaveBeenCalledTimes(1);
          if (lifecycle === 'child-exited') exit();
          else stop.abort();
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (lifecycle === 'committed') {
        expect(closed).not.toHaveBeenCalled();
        expect(obligations.size).toBe(1);
      } else {
        expect(closed).toHaveBeenCalled();
        expect(obligations.size).toBe(0);
      }
      expect(coalesced).toHaveLength(2);
      expect(platform.peerCaptureFor).toHaveBeenCalledWith(launcher);
      expect(child.terminate).toHaveBeenCalledTimes(
        lifecycle === 'rollback' || lifecycle === 'auth-refused' ? 1 : 0,
      );
    } finally {
      daemon.close();
      await (await serving).close();
      await runtime.shutdown('test');
      capture.mockRestore();
    }
    expect(obligations.size).toBe(0);
  },
);

it.each(['before', 'during'] as const)(
  'handles cancellation %s native spawn without beginning capture',
  async (when) => {
    const stopped = new AbortController();
    const reason = new Error('cancelled before spawn');
    if (when === 'before') stopped.abort(reason);
    const read = jest.fn((signal?: AbortSignal): Promise<Uint8Array | null> => {
      signal?.throwIfAborted();
      return Promise.resolve(null);
    });
    const channel: MigrationByteChannel = {
      read,
      write: jest.fn(),
      close: jest.fn(),
    };
    const child = {
      pid: 42,
      exited: new Promise<{ code: number | null; signal: string | null }>(
        () => undefined,
      ),
      commit: jest.fn(),
      terminate: jest.fn((): Promise<void> => Promise.resolve()),
    };
    const spawnWithChannel = jest.fn(
      (): ReturnType<OwnedChildServices['spawnWithChannel']> => {
        if (when === 'during') stopped.abort(reason);
        return Promise.resolve({ child, channel });
      },
    );
    const children: OwnedChildServices = {
      spawn: jest.fn(),
      spawnWithChannel,
    };
    const captureDaemonEvidence = jest.fn();
    const peerIdentity: PeerIdentityServices = {
      claimLauncherChannel: jest.fn(),
      captureLauncherEvidence: jest.fn(),
      captureDaemonEvidence,
    };
    const adapter = createElectronMigrationLaunch({
      enabled: true,
      children,
      peerIdentity,
      expected: {
        teamId: 'ABCDE12345',
        identifier: 'com.example.daemon',
        binding: { kind: 'cdhash', cdhash: 'a'.repeat(40) },
      },
    });
    if (!adapter) throw new Error('adapter missing');
    await expect(
      adapter.spawn(
        {
          executable: '/test/daemon',
          args: ['--migration-channel'],
          environment: {},
        },
        { secret: 'a'.repeat(64), dataRootHash: 'b'.repeat(64) },
        stopped.signal,
      ),
    ).rejects.toBe(reason);
    expect(spawnWithChannel).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(child.terminate).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(read).not.toHaveBeenCalled();
    expect(captureDaemonEvidence).not.toHaveBeenCalled();
  },
);

it('keeps production unavailable independently of configuration and endpoint tokens', () => {
  expect(ELECTRON_MIGRATION_ROLE).toEqual({
    enabled: false,
    reason: 'release-gate-and-v5-ports',
  });
  expect(Object.isFrozen(ELECTRON_MIGRATION_ROLE)).toBe(true);
});

it.each([
  null,
  new Uint8Array(),
  Buffer.from('wrong'),
  Buffer.from('canopy-migration-channel-v1X\nextra'),
])('refuses a malformed or delegated first frame %s', async (bytes) => {
  const capture = jest.fn(() => true);
  const close = jest.fn();
  const channel: MigrationByteChannel = {
    read: () => Promise.resolve(bytes),
    write: jest.fn(),
    close,
  };
  await expect(
    migrationFirstFrame(channel, 'launcher', capture, AbortSignal.timeout(100)),
  ).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it('captures once after the daemon first frame and sends nothing when its identity is refused', async () => {
  const write = jest.fn();
  const close = jest.fn();
  const channel: MigrationByteChannel = {
    read: () => Promise.resolve(Buffer.from('canopy-migration-channel-v1\n')),
    write,
    close,
  };
  const capture = jest.fn(() => false);
  await expect(
    migrationFirstFrame(channel, 'launcher', capture, AbortSignal.timeout(100)),
  ).rejects.toThrow('Migration peer refused.');
  expect(capture).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it('does not compose an enabled launch adapter in production', async () => {
  const { createElectronMigrationLaunch } =
    await import('../migration-channel');
  expect(createElectronMigrationLaunch({ enabled: false })).toBeUndefined();
});

it('closes the inherited end and terminates the owned child when daemon evidence refuses', async () => {
  const { createElectronMigrationLaunch } =
    await import('../migration-channel');
  const write = jest.fn();
  const close = jest.fn();
  const channel: MigrationByteChannel = {
    read: () => Promise.resolve(Buffer.from('canopy-migration-channel-v1\n')),
    write,
    close,
  };
  const terminate = jest.fn((): Promise<void> => Promise.resolve());
  const child = {
    pid: 42,
    exited: new Promise<{ code: number | null; signal: string | null }>(
      () => undefined,
    ),
    commit: jest.fn(),
    terminate,
  };
  const captureDaemonEvidence = jest.fn(() => ({
    ok: false as const,
    reason: 'requirement_unsatisfied' as const,
  }));
  const adapter = createElectronMigrationLaunch({
    enabled: true,
    children: {
      spawn: jest.fn(),
      spawnWithChannel: () => Promise.resolve({ child, channel }),
    },
    peerIdentity: {
      claimLauncherChannel: jest.fn(),
      captureLauncherEvidence: jest.fn(),
      captureDaemonEvidence,
    },
    expected: {
      teamId: 'ABCDE12345',
      identifier: 'com.example.daemon',
      binding: { kind: 'cdhash', cdhash: 'a'.repeat(40) },
    },
  });
  if (!adapter) throw new Error('adapter missing');
  await expect(
    adapter.spawn(
      {
        executable: '/test/daemon',
        args: ['--migration-channel'],
        environment: {},
      },
      { secret: 'a'.repeat(64), dataRootHash: 'b'.repeat(64) },
      new AbortController().signal,
    ),
  ).rejects.toThrow('Migration peer refused.');
  expect(close).toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(captureDaemonEvidence).toHaveBeenCalledTimes(1);
  expect(terminate).toHaveBeenCalledTimes(1);
});

describe('the device key import leg (CAN-8407-5w)', () => {
  const token = { pid: 42, pidversion: 7 };
  const expected: MigrationDaemonExpectation = {
    teamId: 'ABCDE12345',
    identifier: 'com.example.daemon',
    binding: { kind: 'cdhash', cdhash: 'a'.repeat(40) },
  };
  const DEVICE_SESSION = 'a'.repeat(32);
  const COPILOT_SESSION = 'b'.repeat(32);
  const offer = (slot: string, sessionId: string): MigrationWireFrame =>
    encodeMigrationFrame(
      migrationOfferFrame({
        sessionId,
        slot,
        challenge: 'c'.repeat(43),
        operation: 'import',
        purpose: 'migrate',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );

  /**
   * Launches against a daemon that offers the device key and Copilot, and
   * returns every frame the launcher sent, with each imported value copied.
   */
  async function launchWith(
    deviceKey: ElectronMigrationDeviceKey | undefined,
    importAnswer: 'answers' | 'fails' | 'hangs' = 'answers',
  ): Promise<{
    frames: MigrationLauncherFrame[];
    values: Buffer[];
    logged: unknown[][];
    held: unknown[];
  }> {
    const frames: MigrationLauncherFrame[] = [];
    const values: Buffer[] = [];
    // SWAN (4): nothing about the key reaches a log.
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (method) => jest.spyOn(console, method).mockImplementation(() => {}),
    );
    const [daemon, launcher] = bytePair();
    const capture = jest.spyOn(platform, 'peerCaptureFor').mockReturnValue({
      os: 'darwin',
      spawned: { ...token, unreaped: true },
      peer: {
        kind: 'captured',
        token,
        codeToken: token,
        signing: {
          teamId: expected.teamId,
          identifier: expected.identifier,
          buildId: null,
          codeFlags: 0x10000,
          cdhash: 'a'.repeat(40),
        },
        requirement: {
          text: migrationDaemonRequirement(expected),
          satisfied: true,
        },
        staticCheck: 'not-run',
      },
    });
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        authorityId: 'authority',
        runtimeId: 'runtime',
        hostId: 'host',
      },
      modules: [
        defineRuntimeModule({
          name: 'core.vaultMigration',
          plane: 'core',
          definitions: {
            queries: {},
            instructions: CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: {
            queries: {},
            instructions: {
              'core.vaultMigration.exchange': ({ frame }) => {
                const parsed = parseMigrationLauncherFrame(frame);
                if (!parsed.ok) throw new Error(parsed.reason);
                frames.push(parsed.frame);
                if (parsed.frame.type === 'hello')
                  return Promise.resolve({
                    frames: [
                      encodeMigrationFrame({ type: 'welcome' }),
                      offer(REMOTE_CONTROL_DEVICE_KEY_SLOT.id, DEVICE_SESSION),
                      offer('copilot-account', COPILOT_SESSION),
                    ],
                  });
                if (parsed.frame.type === 'import') {
                  values.push(Buffer.from(parsed.frame.value));
                  parsed.frame.value.fill(0);
                  if (importAnswer === 'fails')
                    return Promise.reject(new Error('import failed'));
                  if (importAnswer === 'hangs') return new Promise(() => {});
                }
                return Promise.resolve({
                  frames: [
                    encodeMigrationFrame({
                      type: 'result',
                      sessionId: DEVICE_SESSION,
                      outcome: 'exists',
                    }),
                  ],
                });
              },
            },
            streams: {},
          },
        }),
      ],
      principalFor: () => 'migration-launcher',
      phaseDeadlineMs: 1000,
    });
    await runtime.start();
    const obligations = createCanopyObligationRegistry();
    const auth = { secret: 'a'.repeat(64), dataRootHash: 'b'.repeat(64) };
    const stop = new AbortController();
    const framing = migrationFirstFrame(
      daemon,
      'daemon',
      () => true,
      AbortSignal.timeout(2000),
    );
    const serving: Promise<CanopyControlStreamSession> = Promise.resolve(
      serveCanopyControlStream({
        stream: {
          signal: new AbortController().signal,
          read: async (options) => (await framing).read(options?.signal),
          write: (bytes) => daemon.write(bytes),
          close: (): Promise<void> => {
            daemon.close();
            return Promise.resolve();
          },
        },
        auth,
        dispatcher: runtime.dispatcher,
        operations: runtime.operations,
        caller: {
          principalId: 'migration-launcher',
          clientInstanceId: 'launcher',
          authorityId: 'authority',
          interfaceKind: 'daemon',
          grants: ['core.runtime.read', 'core.vaultMigration.import'],
        },
        obligations,
        buildVersion: '1',
      }),
    );
    const child = {
      pid: token.pid,
      exited: new Promise<{ code: number | null; signal: string | null }>(
        () => undefined,
      ),
      commit: jest.fn(),
      terminate: jest.fn((): Promise<void> => Promise.resolve()),
    };
    const adapter = createElectronMigrationLaunch({
      enabled: true,
      children: {
        spawn: jest.fn(),
        spawnWithChannel: (): ReturnType<
          OwnedChildServices['spawnWithChannel']
        > => Promise.resolve({ child, channel: launcher }),
      },
      peerIdentity: {
        claimLauncherChannel: jest.fn(),
        captureLauncherEvidence: jest.fn(),
        captureDaemonEvidence: () => ({
          ok: true,
          evidence: { role: 'daemon', ...token },
        }),
      },
      expected,
      ...(deviceKey && { deviceKey }),
    });
    if (!adapter) throw new Error('adapter missing');
    try {
      const launched = await adapter.spawn(
        {
          executable: '/test/daemon',
          args: ['--migration-channel'],
          environment: {},
        },
        auth,
        stop.signal,
      );
      launched.commit(stop.signal);
      return {
        frames,
        values,
        logged: consoles.flatMap((spy) => spy.mock.calls),
        held: [adapter, launched],
      };
    } finally {
      stop.abort();
      daemon.close();
      await (await serving).close();
      await runtime.shutdown('test');
      capture.mockRestore();
      for (const spy of consoles) spy.mockRestore();
    }
  }
  const sessionsOf = (frames: MigrationLauncherFrame[]): string[] =>
    frames.flatMap((frame) =>
      frame.type === 'hello' ? [] : [frame.sessionId],
    );

  it('sends hello, then imports exactly the saved key once, and zeroes it', async () => {
    const saved = Buffer.from('saved-device-key-pkcs8');
    const handed = Buffer.from(saved);
    const read = jest.fn(() => Promise.resolve<Uint8Array | null>(handed));
    const { frames, values, logged } = await launchWith({ read });
    expect(logged).toEqual([]);
    expect(frames.map((frame) => frame.type)).toEqual(['hello', 'import']);
    expect(values).toEqual([saved]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(handed.every((byte) => byte === 0)).toBe(true);
    // Copilot's offer gets no frame at all.
    expect(sessionsOf(frames)).toEqual([DEVICE_SESSION]);
  });

  it('zeroes the key even when the import fails, and the launch still succeeds', async () => {
    const handed = Buffer.from('saved-device-key-pkcs8');
    const { frames, logged } = await launchWith(
      { read: () => Promise.resolve(handed) },
      'fails',
    );
    expect(logged).toEqual([]);
    expect(frames.map((frame) => frame.type)).toEqual(['hello', 'import']);
    expect(handed.every((byte) => byte === 0)).toBe(true);
  });

  it('bounds a daemon that never answers: the launch goes on and the key is zeroed', async () => {
    const handed = Buffer.from('saved-device-key-pkcs8');
    const settled = await Promise.race([
      launchWith({ read: () => Promise.resolve(handed) }, 'hangs').then(
        () => 'launched',
      ),
      new Promise((resolve) => setTimeout(() => resolve('stalled'), 8000)),
    ]);
    expect(settled).toBe('launched');
    expect(handed.every((byte) => byte === 0)).toBe(true);
  }, 15_000);

  it('bounds a stalled key read, sends nothing, and zeroes a late key', async () => {
    const late = Buffer.from('saved-device-key-pkcs8');
    let land = (): void => undefined;
    const reading = new Promise<Uint8Array | null>((resolve) => {
      land = (): void => resolve(late);
    });
    const settled = await Promise.race([
      launchWith({ read: () => reading }).then(({ frames }) => frames),
      new Promise((resolve) => setTimeout(() => resolve('stalled'), 8000)),
    ]);
    expect(settled).toEqual([]);
    land();
    await reading;
    await new Promise((resolve) => setImmediate(resolve));
    expect(late.every((byte) => byte === 0)).toBe(true);
  }, 15_000);

  it('keeps the launch going when the key read throws synchronously', async () => {
    const { frames } = await launchWith({
      read: (): Promise<Uint8Array | null> => {
        throw new Error('read failed');
      },
    });
    expect(frames).toEqual([]);
  });

  // SWAN: the key is read once, zeroed, and kept in no data property of the launch.
  it('reads the key once, zeroes the handed buffer, and keeps it in no data property of the launch', async () => {
    const handed = Buffer.from('saved-device-key-pkcs8');
    const read = jest.fn(() => Promise.resolve<Uint8Array | null>(handed));
    const { held } = await launchWith({ read });
    expect(handed.every((byte) => byte === 0)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    // Closures aren't walkable; the zeroing covers a closure-held reference to this buffer.
    const seen = new Set<unknown>();
    const reaches = (value: unknown, depth: number): boolean => {
      if (value === handed) return true;
      if (
        depth > 8 ||
        value === null ||
        (typeof value !== 'object' && typeof value !== 'function') ||
        seen.has(value)
      )
        return false;
      seen.add(value);
      return Reflect.ownKeys(value).some((key) => {
        const property = Reflect.getOwnPropertyDescriptor(value, key);
        return (
          property !== undefined &&
          'value' in property &&
          reaches(property.value, depth + 1)
        );
      });
    };
    expect(held.some((value) => reaches(value, 0))).toBe(false);
  });

  it('sends hello and no import without a saved key', async () => {
    const { frames } = await launchWith({
      read: () => Promise.resolve(null),
    });
    expect(frames.map((frame) => frame.type)).toEqual(['hello']);
  });

  // Pin: without a device key source the launcher sends nothing, as today.
  it('sends nothing without a device key source', async () => {
    const { frames } = await launchWith(undefined);
    expect(frames).toEqual([]);
  });
});
