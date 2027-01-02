import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PlatformByteStream } from '@canopy/core-runtime';
import {
  classifyWindowsPipePeer,
  createPlatformEndpointServices,
  loadWindowsPipeSecurity,
  parseWindowsPipePeer,
  windowsPipePeerCapture,
  type WindowsPipeSecurity,
} from '../endpoints';
import { openSecurePipe } from '../endpoints/windows-pipe';
import {
  createWindowsClosureWitness,
  observeWindowsClosure,
} from '../supervision/windows-closure';

const USER = 'S-1-5-21-1-2-3-1001';
const OWNER = { type: 0, flags: 0, mask: 0x0012019f, sid: USER };
const receipt = (change: object = {}): string =>
  JSON.stringify({
    user: USER,
    owner: USER,
    protected: true,
    aces: [OWNER],
    ...change,
  });
const address = {
  kind: 'named-pipe',
  path: '\\\\.\\pipe\\canopy-x-a',
} as const;
const fails = (message: string) => (): never => {
  throw new Error(message);
};

type Accept = (error: unknown, fd: unknown, peer?: unknown) => void;
function pipe(overrides: Partial<WindowsPipeSecurity> = {}): {
  native: WindowsPipeSecurity;
  closed: jest.Mock;
  accept: Accept;
  bind: () => Promise<{
    next(): Promise<PlatformByteStream>;
    close(): unknown;
  }>;
} {
  let deliver: Accept = fails('The pipe is not listening.');
  const closed = jest.fn();
  const native: WindowsPipeSecurity = {
    userSid: () => USER,
    createServer: () => ({}),
    describe: () => receipt(),
    listen: (_server, callback) => {
      deliver = callback;
    },
    close: closed,
    ...overrides,
  };
  return {
    native,
    closed,
    accept: (...args) => deliver(...args),
    bind: async () => {
      const endpoints = createPlatformEndpointServices('win32', {
        namedPipeSecurity: native,
      });
      if (endpoints.semantics !== 'first-instance-pipe')
        throw new Error('Windows must use named pipes.');
      const bound = await endpoints.bind(address);
      if (bound.kind !== 'bound') throw new Error(bound.kind);
      const incoming = bound.listener.connections()[Symbol.asyncIterator]();
      return {
        next: async () => {
          const arrived = await incoming.next();
          if (arrived.done) throw new Error('No connection.');
          return arrived.value;
        },
        close: () => bound.listener.close(),
      };
    },
  };
}

describe('opening the pipe', () => {
  it.each<[string, Partial<WindowsPipeSecurity>, string, number]>([
    ['the name is taken', { createServer: (): null => null }, 'in-use', 0],
    [
      'there is no handle',
      { createServer: (): string => 'x' },
      'unavailable',
      0,
    ],
    ['access is unknown', { describe: fails('no access') }, 'no access', 1],
    ['it cannot listen', { listen: fails('no thread') }, 'no thread', 1],
  ])('fails and frees the name when %s', async (_name, change, why, closes) => {
    const { bind, closed } = pipe(change);
    await expect(bind()).rejects.toThrow(why);
    expect(closed).toHaveBeenCalledTimes(closes);
  });

  it('never opens a pipe that anyone else could use', async () => {
    const aces = (...list: object[]): string => receipt({ aces: list });
    for (const text of [
      '{"user":',
      undefined,
      receipt({ user: null, owner: null }),
      receipt({ user: 'me', owner: 'me' }),
      receipt({ owner: 'S-1-5-32-544' }),
      receipt({ protected: false }),
      aces(),
      aces(OWNER, { ...OWNER, sid: 'S-1-1-0' }),
      aces({ ...OWNER, sid: 'S-1-1-0' }),
      aces({ ...OWNER, type: 1 }),
      aces({ ...OWNER, flags: 16 }),
      aces({ ...OWNER, mask: 0x1f01ff }),
    ]) {
      const { bind, closed } = pipe({ describe: () => text });
      await expect(bind()).rejects.toThrow('Pipe access unverified.');
      expect(closed).toHaveBeenCalledTimes(1);
    }
  });

  it('takes no more connections after a failed one, and keeps the name until it is closed once', async () => {
    for (const broken of [
      ['ERROR_BROKEN_PIPE', null],
      [null, 'fd'],
    ]) {
      const { bind, accept, closed } = pipe();
      const bound = await bind();
      const next = bound.next();
      accept(broken[0], broken[1]);
      await expect(next).rejects.toThrow('No connection.');
      accept(null, 3);
      expect(closed).not.toHaveBeenCalled();
      await Promise.all([bound.close(), bound.close()]);
      accept(null, 3);
      expect(closed).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses a missing or broken native module', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pipe-addon-'));
    try {
      const file = path.join(dir, 'windows-pipe-security.node');
      const load = (): unknown => loadWindowsPipeSecurity(file);
      expect(load).toThrow('Named pipe security is unavailable.');
      writeFileSync(file, 'not a shared object');
      expect(load).toThrow('Named pipe security is unavailable.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const LOW = 0x1000;
const MEDIUM = 0x2000;
const HIGH = 0x3000;
const TOKEN = {
  sameUser: true,
  integrity: MEDIUM,
  elevated: false,
  appContainer: false,
  restricted: false,
  sameSession: true,
  belowServer: false,
};
const client = (token: object | null = {}, rest: object = {}): object => ({
  pid: 4242,
  sessionId: 1,
  tokenError: token === null ? 1008 : null,
  token: token && { ...TOKEN, ...token },
  ...rest,
});
const UNKNOWN = {
  trust: 'unidentified',
  pid: null,
  sessionId: null,
  integrity: null,
  elevated: null,
  sameSession: null,
  belowServer: null,
};
const identify = (raw: unknown): object =>
  classifyWindowsPipePeer(parseWindowsPipePeer(raw));

describe('identifying who connected', () => {
  it.each<[string, object, string]>([
    ['the same user', {}, 'same-user'],
    ['the same user, elevated', { integrity: HIGH }, 'same-user'],
    ['another user', { sameUser: false }, 'foreign-user'],
    [
      'another user in a sandbox',
      { sameUser: false, restricted: true, integrity: LOW },
      'foreign-user',
    ],
    ['a process just below normal', { integrity: MEDIUM - 1 }, 'low-integrity'],
    ['an app container', { appContainer: true, integrity: HIGH }, 'sandboxed'],
    ['a restricted process', { restricted: true, integrity: LOW }, 'sandboxed'],
  ])('%s, whatever process ID it reports', (_name, token, trust) => {
    for (const pid of [null, 4242, 0xffffffff])
      expect(identify(client(token, { pid }))).toMatchObject({ trust, pid });
  });

  it('reports elevation and session, but never the account ID', () => {
    const facts = { elevated: true, sameSession: false, belowServer: true };
    const peer = identify(client({ ...facts, sid: USER }, { user: USER }));
    expect(peer).toEqual({
      trust: 'same-user',
      pid: 4242,
      sessionId: 1,
      integrity: MEDIUM,
      ...facts,
    });
    expect(identify(client({}, { pid: 0 }))).toMatchObject({ pid: null });
    expect(identify(client(null))).toEqual({
      ...UNKNOWN,
      pid: 4242,
      sessionId: 1,
    });
  });

  it('trusts no incomplete or malformed record', () => {
    for (const raw of [
      ...[undefined, null, [], 'same-user'],
      ...[-1, 1.5, 2 ** 32, '4242'].map((pid) => client({}, { pid })),
      client({}, { sessionId: undefined }),
      client({}, { tokenError: undefined }),
      client({}, { token: [] }),
      ...Object.keys(TOKEN).flatMap((key) =>
        [undefined, 'true', -1].map((value) => client({ [key]: value })),
      ),
    ])
      expect(identify(raw)).toEqual(UNKNOWN);
  });

  it('reads the client late only with a module that supports it', () => {
    const late = {
      readPeer: (): null => null,
      closePeer: (): undefined => undefined,
    };
    const supports = (change: object): boolean =>
      windowsPipePeerCapture({ ...pipe().native, ...change });
    expect(supports({ ...late, peerCapture: 3 })).toBe(true);
    expect(supports({ peerCapture: 3 })).toBe(false);
    expect(supports({ ...late, peerCapture: 2 })).toBe(false);
    expect(supports(late)).toBe(false);
  });
});

(process.platform === 'win32' ? describe.skip : describe)(
  'letting a client in',
  () => {
    let dir = '';
    let count = 0;
    const writers: number[] = [];
    const closing: (() => unknown)[] = [];
    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'pipe-peer-'));
    });
    afterEach(() => Promise.all(closing.splice(0).map((close) => close())));
    afterAll(() => {
      writers.forEach((fd) => closeSync(fd));
      rmSync(dir, { recursive: true, force: true });
    });
    function connection(): { fd: number; say: () => void; open(): boolean } {
      const fifo = path.join(dir, `fifo-${(count += 1)}`);
      execFileSync('mkfifo', [fifo]);
      const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      writers.push(writer);
      return {
        fd,
        say: () => void writeSync(writer, 'hello'),
        open: () => {
          try {
            return fstatSync(fd).isFIFO();
          } catch (error) {
            expect(error).toMatchObject({ code: 'EBADF' });
            return false;
          }
        },
      };
    }
    const REFUSED: [string, object][] = [
      ['foreign-user', { sameUser: false }],
      ['low-integrity', { integrity: LOW }],
      ['sandboxed', { restricted: true }],
    ];

    it('refuses untrusted clients at once and serves the others', async () => {
      const { bind, accept } = pipe();
      const bound = await bind();
      closing.push(() => bound.close());
      for (const [, token] of REFUSED) {
        const refused = connection();
        accept(null, refused.fd, client(token));
        expect(refused.open()).toBe(false);
      }
      accept(null, connection().fd, client({}, { pid: 7 }));
      accept(null, connection().fd, client(null));
      accept(null, connection().fd);
      for (const [trust, pid] of [
        ['same-user', 7],
        ['unidentified', 4242],
        ['unidentified', null],
      ])
        expect((await bound.next()).pipePeer?.()).toMatchObject({ trust, pid });
    });

    it('checks a client on its first message, once', async () => {
      const readPeer = jest.fn((context: object) => client(context));
      const closePeer = jest.fn();
      const late = { peerCapture: 3, readPeer, closePeer };
      const { bind, accept } = pipe(late);
      const bound = await bind();
      closing.push(() => bound.close());
      for (const [trust, token] of [...REFUSED, ['same-user', {}]] as const) {
        const { fd, say } = connection();
        accept(null, fd, token);
        const stream = await bound.next();
        expect(stream.pipePeer?.()).toEqual(UNKNOWN);
        expect(readPeer).not.toHaveBeenCalled();
        say();
        const bytes = await stream.read();
        if (trust === 'same-user')
          expect(Buffer.from(bytes ?? []).toString()).toBe('hello');
        else expect(bytes).toBeNull();
        expect(stream.pipePeer?.()).toMatchObject({ trust });
        expect(readPeer.mock.calls.splice(0)).toEqual([[token]]);
        expect(closePeer.mock.calls.splice(0)).toEqual([[token]]);
      }
      readPeer.mockReturnValueOnce(client(null));
      const unknown = connection();
      accept(null, unknown.fd, {});
      const stream = await bound.next();
      unknown.say();
      expect(await stream.read()).not.toBeNull();
      expect(stream.pipePeer?.()).toMatchObject({
        trust: 'unidentified',
        pid: 4242,
      });
      closePeer.mockClear();
      readPeer.mockClear();
      const idle = { idle: true };
      accept(null, connection().fd, idle);
      await bound.close();
      expect(readPeer).not.toHaveBeenCalled();
      expect(closePeer.mock.calls).toEqual([[idle]]);
      const tardy = connection();
      accept(null, tardy.fd, {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(tardy.open()).toBe(false);
    });

    it('counts a connection toward the work that opened the pipe', async () => {
      const { native, accept } = pipe();
      const witness = createWindowsClosureWitness();
      let finish = (): void => undefined;
      const run = witness.run(async () => {
        openSecurePipe(native, address.path, (socket) => {
          observeWindowsClosure('git')?.close();
          socket.destroy();
        });
        await new Promise<void>((resolve) => (finish = resolve));
      });
      accept(null, connection().fd);
      finish();
      await run;
      const report = witness.finalize();
      expect(report).toMatchObject({ started: 1, pending: 0, unsafe: false });
      expect(witness.accepts(report)).toBe(true);
    });
  },
);
