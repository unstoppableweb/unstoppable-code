import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  classifyWindowsPipePeer,
  createPlatformEndpointServices,
  evaluatePipeDescriptor,
  loadWindowsPipeSecurity,
  parseWindowsPipePeer,
  windowsPipePeerCapture,
  type WindowsPipePeerFacts,
  type WindowsPipeSecurity,
} from '../endpoints';
import type {
  PlatformByteStream,
  PlatformPipeEndpointServices,
} from '@canopy/core-runtime';
import {
  MEDIUM_INTEGRITY_RID,
  openSecurePipe,
} from '../endpoints/windows-pipe';
import {
  captureWindowsClosureContext,
  createWindowsClosureWitness,
  observeWindowsClosure,
} from '../supervision/windows-closure';

// Fake-native contract tests: they prove fail-closed wiring on every host and
// are not Windows security evidence (see windows-pipe-security.test.ts).
const USER = 'S-1-5-21-1-2-3-1001';
const OWNER_ONLY = { type: 0, flags: 0, mask: 0x0012019f, sid: USER };
const receipt = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    user: USER,
    owner: USER,
    protected: true,
    aces: [OWNER_ONLY],
    ...overrides,
  });
const address = {
  kind: 'named-pipe',
  path: '\\\\.\\pipe\\canopy-x-a',
} as const;

type Accept = (error: unknown, fd: unknown) => void;
function fakeNative(overrides: Partial<WindowsPipeSecurity> = {}): {
  readonly native: WindowsPipeSecurity;
  readonly closed: () => number;
  readonly accept: () => Accept | undefined;
} {
  let closes = 0;
  let onConnection: Accept | undefined;
  const server = {};
  const native: WindowsPipeSecurity = {
    userSid: () => USER,
    createServer: () => server,
    describe: () => receipt(),
    listen: (_server, callback) => {
      onConnection = callback;
    },
    close: () => {
      closes += 1;
    },
    ...overrides,
  };
  return { native, closed: () => closes, accept: () => onConnection };
}
const pipes = (native: WindowsPipeSecurity): PlatformPipeEndpointServices => {
  const endpoints = createPlatformEndpointServices('win32', {
    namedPipeSecurity: native,
  });
  if (endpoints.semantics !== 'first-instance-pipe')
    throw new Error('Windows must use named pipes.');
  return endpoints;
};

describe('Windows pipe security contract (fake native)', () => {
  it.each<[string, string, string | null]>([
    ['owner-only', receipt(), null],
    ['malformed', '{"user":', 'receipt is malformed'],
    ['no identity', receipt({ user: null }), 'user identity is unknown'],
    [
      'foreign owner',
      receipt({ owner: 'S-1-5-32-544' }),
      'owned by another account',
    ],
    [
      'inheritable DACL',
      receipt({ protected: false }),
      'DACL inherits entries',
    ],
    ['empty DACL', receipt({ aces: [] }), 'DACL is not owner-only'],
    [
      'Everyone read',
      receipt({
        aces: [OWNER_ONLY, { ...OWNER_ONLY, sid: 'S-1-1-0', mask: 0x120089 }],
      }),
      'DACL is not owner-only',
    ],
    [
      'deny entry',
      receipt({ aces: [{ ...OWNER_ONLY, type: 1 }] }),
      'DACL is not owner-only',
    ],
    [
      'inherited flag',
      receipt({ aces: [{ ...OWNER_ONLY, flags: 16 }] }),
      'DACL is not owner-only',
    ],
    [
      'broader mask',
      receipt({ aces: [{ ...OWNER_ONLY, mask: 0x1f01ff }] }),
      'owner access mask differs',
    ],
  ])('classifies a %s receipt', (_name, text, expected) => {
    expect(evaluatePipeDescriptor(text)).toBe(expected);
  });

  it('reports in-use without closing anything', async () => {
    const fake = fakeNative({ createServer: () => null });
    expect(await pipes(fake.native).bind(address)).toEqual({ kind: 'in-use' });
    expect(fake.closed()).toBe(0);
  });

  it.each<[string, Partial<WindowsPipeSecurity>, string]>([
    [
      'an invalid server handle',
      { createServer: (): string => 'handle' },
      'unavailable',
    ],
    [
      'a non-private descriptor',
      { describe: (): string => receipt({ owner: 'S-1-1-0' }) },
      'Pipe access unverified.',
    ],
    [
      'a describe failure',
      {
        describe: (): never => {
          throw new Error('GetSecurityInfo failed');
        },
      },
      'GetSecurityInfo failed',
    ],
    [
      'a listen failure',
      {
        listen: (): never => {
          throw new Error('CreateThread failed');
        },
      },
      'CreateThread failed',
    ],
  ])(
    'fails closed on %s and releases the server',
    async (_name, overrides, message) => {
      const fake = fakeNative(overrides);
      await expect(pipes(fake.native).bind(address)).rejects.toThrow(message);
      expect(fake.closed()).toBe(overrides.createServer ? 0 : 1);
    },
  );

  it('keeps holding the pipe name after a native accept error until close', async () => {
    for (const [error, fd] of [
      ['ERROR_BROKEN_PIPE', null],
      [null, 'fd'],
    ]) {
      const fake = fakeNative();
      const bound = await pipes(fake.native).bind(address);
      if (bound.kind !== 'bound') throw new Error('Not bound');
      fake.accept()?.(error, fd);
      fake.accept()?.(null, 3);
      expect(fake.closed()).toBe(0);
      await bound.listener.close();
      expect(fake.closed()).toBe(1);
    }
  });

  it('closes the native server exactly once on listener close', async () => {
    const fake = fakeNative();
    const bound = await pipes(fake.native).bind(address);
    if (bound.kind !== 'bound') throw new Error('Not bound');
    await Promise.all([bound.listener.close(), bound.listener.close()]);
    fake.accept()?.(null, 3);
    expect(fake.closed()).toBe(1);
  });

  // The addon's threadsafe callback arrives in whatever context Node gives it
  // (an empty AsyncLocalStorage frame on Node 24); here the fake calls it from
  // the wrong context on purpose. A FIFO stands in for the connected fd.
  (process.platform === 'win32' ? it.skip : it)(
    'admits and reads in the async context that opened the pipe, not the caller context',
    async () => {
      // `listener` names the context that opened the pipe; undefined means the
      // callback ran somewhere else.
      type Seen = { readonly edge: boolean; readonly listener?: string };
      const marker = new AsyncLocalStorage<string>();
      const directory = await mkdtemp(path.join(tmpdir(), 'pipe-context-'));
      const sockets: Socket[] = [];
      const writers: number[] = [];
      try {
        const connect = (fake: ReturnType<typeof fakeNative>): number => {
          const accept = fake.accept();
          if (!accept) throw new Error('The pipe is not listening.');
          const fifo = path.join(directory, `fifo-${writers.length}`);
          execFileSync('mkfifo', [fifo]);
          const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
          writers.push(
            openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK),
          );
          const admitted = sockets.length;
          accept(null, fd);
          if (sockets.length === admitted) closeSync(fd);
          return writers[writers.length - 1];
        };
        const serve = (): {
          readonly fake: ReturnType<typeof fakeNative>;
          readonly seen: Promise<[Seen, Seen]>;
        } => {
          const fake = fakeNative();
          // Production's runner/host guard: a mismatch marks both runs unsafe.
          const check = captureWindowsClosureContext();
          const observe = (): Seen => {
            const edge = observeWindowsClosure('git');
            edge?.close();
            check();
            return { edge: edge !== undefined, listener: marker.getStore() };
          };
          let admitted!: (seen: Seen) => void;
          let read!: (seen: Seen) => void;
          const seen = Promise.all([
            new Promise<Seen>((resolve) => (admitted = resolve)),
            new Promise<Seen>((resolve) => (read = resolve)),
          ]);
          const server = openSecurePipe(fake.native, address.path, (socket) => {
            sockets.push(socket);
            admitted(observe());
            socket.once('data', () => read(observe()));
          });
          if (server === 'in-use') throw new Error('Pipe name in use.');
          return { fake, seen };
        };

        // Opened inside a run; delivered and written from outside any run.
        const witness = createWindowsClosureWitness();
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => (finish = resolve));
        let opened!: (served: ReturnType<typeof serve>) => void;
        const ready = new Promise<ReturnType<typeof serve>>(
          (resolve) => (opened = resolve),
        );
        const run = witness.run(async () => {
          opened(marker.run('run', serve));
          await finished;
        });
        const inside = await ready;
        expect(observeWindowsClosure('git')).toBeUndefined();
        expect(marker.getStore()).toBeUndefined();
        writeSync(connect(inside.fake), 'ping');
        const seen = await inside.seen;
        finish();
        await run;
        const report = witness.finalize();
        expect(seen).toEqual([
          { edge: true, listener: 'run' },
          { edge: true, listener: 'run' },
        ]);
        expect(report).toMatchObject({ started: 2, pending: 0, unsafe: false });
        expect(witness.accepts(report)).toBe(true);

        // Control: opened outside any run, delivered from inside another run.
        const outside = marker.run('control', serve);
        const other = createWindowsClosureWitness();
        await other.run(() =>
          marker.run('caller', () => {
            writeSync(connect(outside.fake), 'ping');
          }),
        );
        expect(await outside.seen).toEqual([
          { edge: false, listener: 'control' },
          { edge: false, listener: 'control' },
        ]);
        expect(other.finalize()).toMatchObject({ started: 0, unsafe: false });
      } finally {
        for (const socket of sockets) socket.destroy();
        for (const fd of writers) closeSync(fd);
        await rm(directory, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it('refuses a missing or non-addon module with fixed text', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pipe-addon-'));
    try {
      const bogus = path.join(directory, 'windows-pipe-security.node');
      expect(() => loadWindowsPipeSecurity(bogus)).toThrow(
        'Named pipe security is unavailable.',
      );
      await writeFile(bogus, 'not a shared object');
      expect(() => loadWindowsPipeSecurity(bogus)).toThrow(
        'Named pipe security is unavailable.',
      );
      expect(() => loadWindowsPipeSecurity('')).toThrow(
        'Named pipe security is unavailable.',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

// CAN-6986: fake-native tests for the accept-time pipe peer. They pin the JS
// half of the contract on every host; the native half is exercised on Windows
// by windows-pipe-accept-context.test.ts.

const PEER_RECEIPT = JSON.stringify({
  user: USER,
  owner: USER,
  protected: true,
  aces: [{ type: 0, flags: 0, mask: 0x0012019f, sid: USER }],
});

const IL_LOW = 0x1000;
const IL_MEDIUM = 0x2000;
const IL_MEDIUM_PLUS = 0x2100;
const IL_HIGH = 0x3000;
const IL_SYSTEM = 0x4000;

/** The record the addon builds for a same-user, medium, unsandboxed client. */
const peerRecord = (
  token: Record<string, unknown> | null = {},
  rest: Record<string, unknown> = {},
): Record<string, unknown> => ({
  pid: 4242,
  sessionId: 1,
  tokenError: token === null ? 1008 : null,
  token:
    token === null
      ? null
      : {
          sameUser: true,
          integrity: IL_MEDIUM,
          elevated: false,
          appContainer: false,
          restricted: false,
          sameSession: true,
          belowServer: false,
          ...token,
        },
  ...rest,
});

const classifyPeer = (
  raw: unknown,
): ReturnType<typeof classifyWindowsPipePeer> =>
  classifyWindowsPipePeer(parseWindowsPipePeer(raw));

describe('Windows pipe peer record (CAN-6986)', () => {
  it('parses the native peer record and drops nothing it needs', () => {
    expect(parseWindowsPipePeer(peerRecord({ elevated: true }))).toEqual({
      pid: 4242,
      sessionId: 1,
      tokenError: null,
      token: {
        sameUser: true,
        integrity: IL_MEDIUM,
        elevated: true,
        appContainer: false,
        restricted: false,
        sameSession: true,
        belowServer: false,
      },
    } satisfies WindowsPipePeerFacts);
  });

  it('never carries a SID, even when the record has one', () => {
    const facts = parseWindowsPipePeer(
      peerRecord({ sid: USER }, { user: USER, sid: USER }),
    );
    expect(JSON.stringify(facts)).not.toContain('S-1-');
    expect(
      JSON.stringify(classifyPeer(peerRecord({ sid: USER }))),
    ).not.toContain('S-1-');
  });

  it.each<[string, unknown]>([
    ['undefined (an addon from before peer capture)', undefined],
    ['null (the addon could not build the record)', null],
    ['an array', []],
    ['a string', 'same-user'],
    ['a negative pid', peerRecord({}, { pid: -1 })],
    ['a fractional pid', peerRecord({}, { pid: 1.5 })],
    ['a pid above DWORD', peerRecord({}, { pid: 2 ** 32 })],
    ['a string pid', peerRecord({}, { pid: '4242' })],
    ['a missing session', peerRecord({}, { sessionId: undefined })],
    ['a missing tokenError', peerRecord({}, { tokenError: undefined })],
    ['a string sameUser', peerRecord({ sameUser: 'true' })],
    ['a truthy number sameUser', peerRecord({ sameUser: 1 })],
    ['a missing integrity', peerRecord({ integrity: undefined })],
    ['a negative integrity', peerRecord({ integrity: -1 })],
    ['a missing appContainer', peerRecord({ appContainer: undefined })],
    ['a missing restricted', peerRecord({ restricted: undefined })],
    ['a missing elevated', peerRecord({ elevated: undefined })],
    [
      'a missing sameSession (a version 1 record)',
      peerRecord({ sameSession: undefined }),
    ],
    ['a string belowServer', peerRecord({ belowServer: 'false' })],
    ['a missing belowServer', peerRecord({ belowServer: undefined })],
    ['a token that is an array', peerRecord({}, { token: [] })],
  ])('treats %s as unidentified, never same-user', (_name, raw) => {
    expect(parseWindowsPipePeer(raw)).toBeNull();
    expect(classifyPeer(raw)).toEqual({
      trust: 'unidentified',
      pid: null,
      sessionId: null,
      integrity: null,
      elevated: null,
      sameSession: null,
      belowServer: null,
    });
  });

  it('keeps the pid and session of a client whose token was unreadable', () => {
    // e.g. ERROR_CANT_OPEN_ANONYMOUS (1347) for an anonymous-level client.
    expect(classifyPeer(peerRecord(null, { tokenError: 1347 }))).toEqual({
      trust: 'unidentified',
      pid: 4242,
      sessionId: 1,
      integrity: null,
      elevated: null,
      sameSession: null,
      belowServer: null,
    });
  });

  describe('SID comparison', () => {
    it('trusts only a token whose user the addon found equal to the server', () => {
      expect(classifyPeer(peerRecord()).trust).toBe('same-user');
      expect(classifyPeer(peerRecord({ sameUser: false })).trust).toBe(
        'foreign-user',
      );
    });

    it('checks the user before anything else', () => {
      // A foreign user is foreign whatever else its token says.
      for (const token of [
        { integrity: IL_SYSTEM, elevated: true },
        { integrity: IL_LOW },
        { appContainer: true },
        { restricted: true },
      ])
        expect(
          classifyPeer(peerRecord({ ...token, sameUser: false })).trust,
        ).toBe('foreign-user');
    });
  });

  describe('integrity levels', () => {
    it.each<[string, number, string]>([
      ['untrusted', 0, 'low-integrity'],
      ['low', IL_LOW, 'low-integrity'],
      ['just under medium', MEDIUM_INTEGRITY_RID - 1, 'low-integrity'],
      ['medium', IL_MEDIUM, 'same-user'],
      ['medium plus (UIAccess)', IL_MEDIUM_PLUS, 'same-user'],
      ['high (elevated)', IL_HIGH, 'same-user'],
      ['system', IL_SYSTEM, 'same-user'],
    ])('a same-user %s client is %s', (_name, integrity, trust) => {
      expect(classifyPeer(peerRecord({ integrity })).trust).toBe(trust);
    });

    it('flags AppContainer and restricted tokens as sandboxed at any integrity', () => {
      for (const integrity of [IL_LOW, IL_MEDIUM, IL_HIGH]) {
        expect(
          classifyPeer(peerRecord({ integrity, appContainer: true })).trust,
        ).toBe('sandboxed');
        expect(
          classifyPeer(peerRecord({ integrity, restricted: true })).trust,
        ).toBe('sandboxed');
      }
    });

    it('records elevation and integrity for the takeover decision without enforcing them', () => {
      const elevated = classifyPeer(
        peerRecord({ integrity: IL_HIGH, elevated: true }),
      );
      const plain = classifyPeer(peerRecord());
      expect(elevated).toMatchObject({
        trust: 'same-user',
        elevated: true,
        integrity: IL_HIGH,
      });
      expect(plain).toMatchObject({
        trust: 'same-user',
        elevated: false,
        integrity: IL_MEDIUM,
      });
    });
  });

  describe('session and privilege relative to the server (for the takeover)', () => {
    it.each<[string, Record<string, unknown>]>([
      ['another session', { sameSession: false }],
      ['below the server', { belowServer: true }],
      [
        'an elevated client of a non-elevated server',
        { elevated: true, integrity: IL_HIGH, belowServer: true },
      ],
    ])('records %s without changing the same-user verdict', (_name, token) => {
      const peer = classifyPeer(peerRecord(token));
      expect(peer.trust).toBe('same-user');
      expect(peer).toMatchObject({
        sameSession: token.sameSession ?? true,
        belowServer: token.belowServer ?? false,
      });
    });

    it('carries the token-derived session flag apart from the reported session id', () => {
      // The reported id can be anything; only the token flag is the server's read.
      expect(
        classifyPeer(peerRecord({ sameSession: false }, { sessionId: 1 })),
      ).toMatchObject({ sessionId: 1, sameSession: false });
    });
  });

  describe('the pid is never trusted', () => {
    it('does not change the verdict whatever pid the client reports', () => {
      for (const pid of [null, 4, process.pid, 4242, 0xffffffff]) {
        expect(classifyPeer(peerRecord({}, { pid })).trust).toBe('same-user');
        expect(
          classifyPeer(peerRecord({ sameUser: false }, { pid })).trust,
        ).toBe('foreign-user');
        expect(classifyPeer(peerRecord(null, { pid })).trust).toBe(
          'unidentified',
        );
      }
    });

    it('carries the reported pid as a hint only, and drops pid 0', () => {
      expect(classifyPeer(peerRecord({}, { pid: 4242 })).pid).toBe(4242);
      expect(classifyPeer(peerRecord({}, { pid: 0 })).pid).toBeNull();
      expect(classifyPeer(peerRecord({}, { pid: null })).pid).toBeNull();
    });
  });

  it('reads the capture version the addon exports', () => {
    const base = peerFakeNative().native;
    expect(windowsPipePeerCapture(base)).toBe(false);
    const lazy = {
      ...base,
      readPeer: (): null => null,
      closePeer: (): void => undefined,
    };
    expect(windowsPipePeerCapture({ ...lazy, peerCapture: 3 })).toBe(true);
    expect(windowsPipePeerCapture({ ...base, peerCapture: 3 })).toBe(false);
    expect(windowsPipePeerCapture({ ...lazy, peerCapture: 2 })).toBe(false);
    // Version 1 had no token session or comparison with the server.
    expect(windowsPipePeerCapture({ ...base, peerCapture: 1 })).toBe(false);
    expect(windowsPipePeerCapture({ ...base, peerCapture: '2' })).toBe(false);
  });
});

type PeerAccept = (error: unknown, fd: unknown, peer?: unknown) => void;
function peerFakeNative(): {
  readonly native: WindowsPipeSecurity;
  readonly accept: () => PeerAccept;
} {
  let onConnection: PeerAccept | undefined;
  const native: WindowsPipeSecurity = {
    userSid: () => USER,
    createServer: () => ({}),
    describe: () => PEER_RECEIPT,
    listen: (_server, callback) => {
      onConnection = callback;
    },
    close: () => undefined,
  };
  return {
    native,
    accept: () => {
      if (!onConnection) throw new Error('The pipe is not listening.');
      return onConnection;
    },
  };
}

const fdIsOpen = (fd: number): boolean => {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
};

// A FIFO stands in for the connected pipe fd, as in windows-pipe-contract.
(process.platform === 'win32' ? describe.skip : describe)(
  'Windows pipe admission by peer (fake native)',
  () => {
    let directory: string;
    let fifos = 0;
    const writers: number[] = [];
    beforeAll(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'pipe-peer-'));
    });
    afterAll(async () => {
      for (const fd of writers) closeSync(fd);
      await rm(directory, { recursive: true, force: true });
    });
    const peerFd = (): number => {
      const fifo = path.join(directory, `fifo-${(fifos += 1)}`);
      execFileSync('mkfifo', [fifo]);
      const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      writers.push(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      return fd;
    };
    const bindPeerPipe = async (
      overrides: Partial<WindowsPipeSecurity> = {},
    ): Promise<{
      readonly fake: ReturnType<typeof peerFakeNative>;
      readonly next: () => Promise<PlatformByteStream>;
      readonly close: () => Promise<void>;
    }> => {
      const fake = peerFakeNative();
      const endpoints = createPlatformEndpointServices('win32', {
        namedPipeSecurity: { ...fake.native, ...overrides },
      }) as PlatformPipeEndpointServices;
      const bound = await endpoints.bind({
        kind: 'named-pipe',
        path: '\\\\.\\pipe\\canopy-peer-test',
      });
      if (bound.kind !== 'bound') throw new Error('Not bound');
      const incoming = bound.listener.connections()[Symbol.asyncIterator]();
      return {
        fake,
        next: async () => {
          const result = await incoming.next();
          if (result.done) throw new Error('No stream.');
          return result.value;
        },
        close: () => bound.listener.close(),
      };
    };

    it('admits a same-user client and carries its identity on the stream', async () => {
      const served = await bindPeerPipe();
      try {
        served.fake.accept()(null, peerFd(), peerRecord({ elevated: true }));
        const stream = await served.next();
        expect(stream.pipePeer?.()).toEqual({
          trust: 'same-user',
          pid: 4242,
          sessionId: 1,
          integrity: IL_MEDIUM,
          elevated: true,
          sameSession: true,
          belowServer: false,
        });
      } finally {
        await served.close();
      }
    });

    it('admits before input, captures a lazy peer once after the first read and releases its handle', async () => {
      const context = {};
      const readPeer = jest.fn(() => peerRecord());
      const closePeer = jest.fn();
      const served = await bindPeerPipe({
        peerCapture: 3,
        readPeer,
        closePeer,
      });
      try {
        served.fake.accept()(null, peerFd(), context);
        const stream = await served.next();
        expect(stream.pipePeer?.().trust).toBe('unidentified');
        expect(readPeer).not.toHaveBeenCalled();
        writeSync(writers[writers.length - 1], 'handshake');
        expect(Buffer.from((await stream.read()) ?? []).toString()).toBe(
          'handshake',
        );
        expect(stream.pipePeer?.().trust).toBe('same-user');
        expect(stream.pipePeer?.().trust).toBe('same-user');
        expect(readPeer).toHaveBeenCalledTimes(1);
        expect(readPeer).toHaveBeenCalledWith(context);
        expect(closePeer).toHaveBeenCalledTimes(1);
      } finally {
        await served.close();
      }
    });

    it('releases an idle lazy peer when the listener closes without impersonating', async () => {
      const context = {};
      const readPeer = jest.fn(() => peerRecord());
      const closePeer = jest.fn();
      const served = await bindPeerPipe({
        peerCapture: 3,
        readPeer,
        closePeer,
      });
      served.fake.accept()(null, peerFd(), context);
      await served.close();
      expect(readPeer).not.toHaveBeenCalled();
      expect(closePeer).toHaveBeenCalledTimes(1);
      expect(closePeer).toHaveBeenCalledWith(context);
    });

    it.each([
      ['foreign-user', peerRecord({ sameUser: false })],
      ['low-integrity', peerRecord({ integrity: IL_LOW })],
      ['sandboxed', peerRecord({ restricted: true })],
    ])(
      'refuses a lazy %s peer after input and still admits the next client',
      async (_trust, record) => {
        const readPeer = jest.fn(() => record);
        const closePeer = jest.fn();
        const served = await bindPeerPipe({
          peerCapture: 3,
          readPeer,
          closePeer,
        });
        try {
          served.fake.accept()(null, peerFd(), {});
          const refused = await served.next();
          writeSync(writers[writers.length - 1], 'handshake');
          expect(await refused.read()).toBeNull();
          expect(refused.pipePeer?.().trust).toBe(_trust);
          readPeer.mockReturnValue(peerRecord());
          served.fake.accept()(null, peerFd(), {});
          const accepted = await served.next();
          writeSync(writers[writers.length - 1], 'handshake');
          expect(await accepted.read()).not.toBeNull();
          expect(accepted.pipePeer?.().trust).toBe('same-user');
          expect(readPeer).toHaveBeenCalledTimes(2);
          expect(closePeer).toHaveBeenCalledTimes(2);
        } finally {
          await served.close();
        }
      },
    );

    it('admits a lazy unidentified peer after input without adding a refusal policy', async () => {
      const served = await bindPeerPipe({
        peerCapture: 3,
        readPeer: () => peerRecord(null),
        closePeer: () => undefined,
      });
      try {
        served.fake.accept()(null, peerFd(), {});
        const stream = await served.next();
        writeSync(writers[writers.length - 1], 'handshake');
        expect(await stream.read()).not.toBeNull();
        expect(stream.pipePeer?.()).toMatchObject({
          trust: 'unidentified',
          pid: 4242,
        });
      } finally {
        await served.close();
      }
    });

    it.each<[string, Record<string, unknown>]>([
      ['a foreign user', peerRecord({ sameUser: false })],
      ['a low-integrity client', peerRecord({ integrity: IL_LOW })],
      ['an AppContainer client', peerRecord({ appContainer: true })],
      ['a restricted-token client', peerRecord({ restricted: true })],
    ])(
      'refuses %s at accept: closes the fd and admits nothing',
      async (_name, peer) => {
        const served = await bindPeerPipe();
        try {
          const refused = peerFd();
          served.fake.accept()(null, refused, peer);
          expect(fdIsOpen(refused)).toBe(false);
          // The listener keeps accepting: the next good client is the first stream.
          served.fake.accept()(null, peerFd(), peerRecord({}, { pid: 7 }));
          expect((await served.next()).pipePeer?.()).toMatchObject({
            trust: 'same-user',
            pid: 7,
          });
        } finally {
          await served.close();
        }
      },
    );

    it('admits an unidentified client as an ordinary connection, as before CAN-6986', async () => {
      const served = await bindPeerPipe();
      try {
        // Old addon: two arguments. New addon: a record with no token.
        served.fake.accept()(null, peerFd());
        served.fake.accept()(null, peerFd(), peerRecord(null));
        for (const pid of [null, 4242])
          expect((await served.next()).pipePeer?.()).toMatchObject({
            trust: 'unidentified',
            pid,
          });
      } finally {
        await served.close();
      }
    });
  },
);
