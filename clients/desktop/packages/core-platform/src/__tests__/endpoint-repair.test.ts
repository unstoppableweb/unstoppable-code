import { promises as fsPromises } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  PlatformProcessInspection,
  PlatformSecureFileServices,
  PlatformSocketProbeResult,
} from '@canopy/core-runtime';
import {
  repairCanopyDaemonEndpoint,
  type CanopyEndpointRepairOptions,
  type EndpointRepairClaimPort,
} from '@canopy/core-runtime/node';
import { createCanopyStartupClaimPort } from '@canopy/core-transport/node';
import { createPlatformServices, createPlatformEndpointServices } from '..';
import type {
  PlatformRenameResult,
  PlatformStartupClaim,
} from '@canopy/core-runtime';

const posix = process.platform === 'win32' ? describe.skip : describe;
const os = process.platform === 'darwin' ? 'darwin' : 'linux';
const folder = 'endpoint-repair-20261107T120000Z';
const EARLIER = { pid: 2_000_001, startIdentity: 'earlier-run' };
const running = (startIdentity: string): PlatformProcessInspection => ({
  state: 'running',
  startIdentity,
});

posix('repairing the connection files an earlier daemon left', () => {
  let root: string;
  let options: CanopyEndpointRepairOptions;
  let claims: EndpointRepairClaimPort;
  let descriptor: object;
  let earlier: PlatformProcessInspection;
  let socket: string;
  let self: string;
  const at = (name: string): string => join(root, 'runtime', name);
  const claimPort = (
    owner = { pid: process.pid, startIdentity: self },
  ): ReturnType<typeof createCanopyStartupClaimPort> =>
    createCanopyStartupClaimPort({
      dataRoot: root,
      owner,
      inspectProcess: (pid) =>
        Promise.resolve(
          pid === process.pid
            ? { kind: 'alive', startIdentity: self }
            : earlier.state === 'running'
              ? { kind: 'alive', startIdentity: earlier.startIdentity }
              : { kind: 'dead' },
        ),
    });
  const record = (changes: object = {}): Promise<void> => {
    descriptor = { ...descriptor, ...changes };
    return writeFile(at('core.json'), JSON.stringify(descriptor), {
      mode: 0o600,
    });
  };
  const probe = (result: PlatformSocketProbeResult): void => {
    const { endpoints } = options.platform;
    if (endpoints.semantics === 'filesystem-socket')
      options = {
        ...options,
        platform: {
          ...options.platform,
          endpoints: {
            ...endpoints,
            probe: (): Promise<PlatformSocketProbeResult> =>
              Promise.resolve(result),
          },
        },
      };
  };
  const secureFiles = (
    change: (
      real: PlatformSecureFileServices,
    ) => Partial<PlatformSecureFileServices>,
  ): void => {
    const real = options.platform.secureFiles;
    options = {
      ...options,
      platform: {
        ...options.platform,
        secureFiles: { ...real, ...change(real) },
      },
    };
  };
  const repair = (): ReturnType<typeof repairCanopyDaemonEndpoint> =>
    repairCanopyDaemonEndpoint(options);
  async function files(): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const name of await readdir(at(''), { recursive: true })) {
      const entry = await lstat(at(name));
      found[name] = entry.isFile()
        ? await readFile(at(name), 'utf8')
        : entry.isSymbolicLink()
          ? `-> ${await readlink(at(name))}`
          : entry.isDirectory()
            ? `folder ${(entry.mode & 0o777).toString(8)}`
            : `socket ${entry.ino}`;
    }
    return found;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'er-')));
    await mkdir(at(''), { mode: 0o700 });
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(at('core.sock'), resolve),
    );
    await link(at('core.sock'), at('pin'));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rename(at('pin'), at('core.sock'));
    const inode = String((await lstat(at('core.sock'))).ino);
    socket = `socket ${inode}`;
    descriptor = {
      version: 1,
      ...EARLIER,
      endpoint: { kind: 'socket', path: at('core.sock') },
      protocolRange: { min: 1, max: 1 },
      buildVersion: 'test',
      tokenRef: at('old.token'),
      socketIdentity: { device: '999999', inode },
    };
    await record();
    await writeFile(at('old.token'), 'earlier-token', { mode: 0o600 });
    earlier = { state: 'absent' };
    self = 'repair';
    claims = claimPort();
    const platform = createPlatformServices(
      os,
      createPlatformEndpointServices(os),
    );
    options = {
      os,
      dataRoot: root,
      claims: (): Promise<EndpointRepairClaimPort> => Promise.resolve(claims),
      now: (): Date => new Date('2026-11-07T12:00:00Z'),
      platform: {
        ...platform,
        supervision: {
          ...platform.supervision,
          inspectProcess: ({ pid }): Promise<PlatformProcessInspection> =>
            Promise.resolve(pid === process.pid ? running(self) : earlier),
        },
      },
    };
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it.each<[string, PlatformProcessInspection]>([
    ['is gone', { state: 'absent' }],
    ['lost its PID to another process', running('another')],
  ])(
    'moves them to a private folder once the earlier daemon %s, keeping other starts out',
    async (_case, state) => {
      earlier = state;
      const during: string[] = [];
      secureFiles((real) => ({
        rename: async (request): Promise<PlatformRenameResult> => {
          const other = await claimPort().tryAcquire(undefined, {
            recoverDeparted: true,
          });
          during.push(other.kind);
          return real.rename(request);
        },
      }));
      expect(await repair()).toEqual({
        kind: 'repaired',
        message: `Moved the earlier run's connection files to ${folder}.`,
      });
      expect(during).toEqual(['held', 'held']);
      const repaired = {
        [folder]: 'folder 700',
        [`${folder}/core.sock`]: socket,
        [`${folder}/core.json`]: JSON.stringify(descriptor),
        [`${folder}/core.token`]: 'earlier-token',
      };
      expect(await files()).toEqual(repaired);
      expect(await repair()).toEqual({
        kind: 'noop',
        message: 'Nothing to repair.',
      });
      expect(await files()).toEqual(repaired);
    },
  );

  const unsafe = 'connection files could not be safely preserved.';
  const foreign = 'the endpoint does not belong to the earlier run.';
  const notThisEndpoint = 'descriptor does not identify this endpoint.';
  const notPrivate = 'connection file is not a private regular file.';
  const live = 'endpoint is live or ambiguous.';
  const owned = 'the earlier owner is live or unverifiable.';
  it.each<[string, string, () => unknown]>([
    [
      'the record is missing',
      unsafe,
      (): Promise<void> => unlink(at('core.json')),
    ],
    [
      'the record is cut short',
      unsafe,
      (): Promise<void> => writeFile(at('core.json'), '{'),
    ],
    [
      'the record is oversized',
      'descriptor is invalid.',
      (): Promise<void> => writeFile(at('core.json'), ' '.repeat(65537)),
    ],
    [
      'others can read the record',
      notPrivate,
      (): Promise<void> => chmod(at('core.json'), 0o644),
    ],
    [
      'the record is a link',
      notPrivate,
      async (): Promise<void> => {
        await rename(at('core.json'), at('elsewhere.json'));
        await symlink(at('elsewhere.json'), at('core.json'));
      },
    ],
    [
      'the record names a pipe',
      notThisEndpoint,
      (): Promise<void> =>
        record({ endpoint: { kind: 'pipe', path: at('core.sock') } }),
    ],
    [
      'the record names another socket',
      notThisEndpoint,
      (): Promise<void> =>
        record({ endpoint: { kind: 'socket', path: at('old.token') } }),
    ],
    [
      'the socket belongs to a later run',
      foreign,
      (): Promise<void> =>
        record({ socketIdentity: { device: '1', inode: '1' } }),
    ],
    [
      'the record does not say which socket it had',
      foreign,
      (): Promise<void> => record({ socketIdentity: undefined }),
    ],
    ['a daemon answers', live, (): void => probe({ state: 'live' })],
    [
      'the socket cannot be probed',
      live,
      (): void => probe({ state: 'ambiguous', reason: 'private path' }),
    ],
    [
      'the earlier daemon still runs',
      owned,
      (): void => {
        earlier = running(EARLIER.startIdentity);
      },
    ],
    [
      'the earlier daemon cannot be inspected',
      owned,
      (): void => {
        earlier = { state: 'unverifiable', reason: 'private' };
      },
    ],
    [
      'this process cannot be identified',
      'this process identity is unverifiable.',
      (): void => {
        options = { ...options, selfPid: EARLIER.pid };
      },
    ],
    ...(['held', 'ambiguous'] as const).map(
      (kind): [string, string, () => unknown] => [
        `the startup claim is ${kind}`,
        'startup claim is held or ambiguous.',
        () => {
          claims = {
            ...claims,
            tryAcquire: (): Promise<{ kind: 'ambiguous' | 'held' }> =>
              Promise.resolve({ kind }),
          };
        },
      ],
    ),
    [
      'others can open the runtime folder',
      'runtime directories are not private and canonical.',
      (): Promise<void> => chmod(at(''), 0o755),
    ],
    [
      'the backup folder already exists',
      unsafe,
      (): Promise<void> => mkdir(at(folder)),
    ],
  ])('refuses and moves nothing when %s', async (_case, message, arrange) => {
    await arrange();
    const before = await files();
    expect(await repair()).toEqual({
      kind: 'refused',
      message: `Repair refused: ${message}`,
    });
    expect(await files()).toEqual(before);
  });

  it('leaves a bind an earlier start never finished to the next start', async () => {
    earlier = running(EARLIER.startIdentity);
    const crashed = claimPort(EARLIER);
    const held = await crashed.tryAcquire();
    if (held.kind !== 'acquired') throw new Error('Claim unavailable');
    await crashed.markEndpointBind(held.handle);
    earlier = { state: 'absent' };
    expect(await repair()).toEqual({
      kind: 'refused',
      message:
        'Repair refused: the next daemon start must recover the earlier endpoint bind.',
    });
    expect(await files()).toMatchObject({
      'core.sock': socket,
      'core.json': JSON.stringify(descriptor),
      'old.token': 'earlier-token',
    });
    self = 'next start';
    expect(
      await claimPort().tryAcquire(undefined, { recoverDeparted: true }),
    ).toMatchObject({ kind: 'acquired', recovered: { endpointBound: true } });
  });

  it.each<[string, () => unknown]>([
    ['is missing', (): Promise<void> => unlink(at('old.token'))],
    [
      'is outside the runtime folder',
      async (): Promise<void> => {
        await writeFile(join(root, 'outside'), 'outside', { mode: 0o600 });
        await record({ tokenRef: join(root, 'outside') });
      },
    ],
    [
      'is a link',
      async (): Promise<void> => {
        await rename(at('old.token'), at('real.token'));
        await symlink(at('real.token'), at('old.token'));
      },
    ],
    [
      'is a second name for the socket',
      async (): Promise<void> => {
        await unlink(at('old.token'));
        await link(at('core.sock'), at('old.token'));
      },
    ],
    [
      'is the startup claim',
      (): Promise<void> => record({ tokenRef: at('startup-claim.json') }),
    ],
  ])('repairs without touching a token that %s', async (_case, arrange) => {
    await arrange();
    const {
      'core.sock': endpoint,
      'core.json': recorded,
      ...others
    } = await files();
    expect((await repair()).kind).toBe('repaired');
    expect(await files()).toEqual({
      ...others,
      [folder]: 'folder 700',
      [`${folder}/core.sock`]: endpoint,
      [`${folder}/core.json`]: recorded,
    });
  });

  const replace = async (name: string): Promise<void> => {
    await rename(at(name), at(`${name}.original`));
    await writeFile(at(name), 'replacement', { mode: 0o600 });
  };
  it.each<[string, string, () => unknown]>([
    ...['core.sock', 'core.json', 'old.token'].map(
      (name): [string, string, () => unknown] => [
        `${name} is replaced`,
        'connection file changed.',
        () => replace(name),
      ],
    ),
    [
      'the token disappears',
      unsafe,
      (): Promise<void> => unlink(at('old.token')),
    ],
    [
      'the claim is lost',
      'startup claim changed.',
      (): Promise<void> => unlink(at('startup-claim.json')),
    ],
  ])(
    'refuses and moves nothing when %s just before the move',
    async (_case, message, change) => {
      const identity = claims.identity.bind(claims);
      let checks = 0;
      let before: Record<string, string> = {};
      claims = {
        ...claims,
        identity: async (handle): Promise<PlatformStartupClaim | null> => {
          if (++checks === 2) {
            await change();
            before = await files();
          }
          return identity(handle);
        },
      };
      expect((await repair()).message).toContain(`Repair refused: ${message}`);
      delete before['startup-claim.json'];
      expect(await files()).toEqual(before);
    },
  );

  const unmovable = (name: string) => (): void =>
    secureFiles((real) => ({
      rename: (request) =>
        request.from === at(name)
          ? Promise.reject(new Error('private path'))
          : real.rename(request),
    }));
  const unflushed = (name: string) => (): void =>
    secureFiles((real) => ({
      syncDirectory: (path) =>
        path === join(at(name))
          ? Promise.resolve('unsupported')
          : real.syncDirectory(path),
    }));
  const moved = ['core.json', 'core.sock', 'core.token'].map(
    (name) => `${folder}/${name}`,
  );
  it.each<[string, string[], () => unknown]>([
    [
      'the socket cannot be moved',
      ['core.json', 'core.sock', 'old.token'],
      (): unknown =>
        jest
          .spyOn(fsPromises, 'rename')
          .mockRejectedValueOnce(new Error('/private/socket')),
    ],
    [
      'the record cannot be moved',
      ['core.json', `${folder}/core.sock`, 'old.token'],
      unmovable('core.json'),
    ],
    [
      'the token cannot be moved',
      [`${folder}/core.json`, `${folder}/core.sock`, 'old.token'],
      unmovable('old.token'),
    ],
    [
      'the token is replaced after the record moved',
      [
        `${folder}/core.json`,
        `${folder}/core.sock`,
        'old.token',
        'old.token.original',
      ],
      (): void =>
        secureFiles((real) => ({
          rename: async (request): Promise<PlatformRenameResult> => {
            const result = await real.rename(request);
            await replace('old.token');
            return result;
          },
        })),
    ],
    [
      'the backup folder cannot be flushed',
      moved,
      (): void => unflushed(folder)(),
    ],
    [
      'the runtime folder cannot be flushed',
      moved,
      (): void => unflushed('')(),
    ],
  ])(
    'says the repair is incomplete, keeps every file and frees the claim when %s',
    async (_case, kept, arrange) => {
      await arrange();
      expect(await repair()).toEqual({
        kind: 'incomplete',
        message: `Repair incomplete. Preserved files remain in ${folder}; inspect this folder before trying again.`,
      });
      expect(Object.keys(await files()).sort()).toEqual(
        [folder, ...kept].sort(),
      );
    },
  );

  it('says so, without private details, when it cannot free the claim', async () => {
    const onCleanupFailure = jest.fn();
    options = { ...options, onCleanupFailure };
    claims = {
      ...claims,
      release: (): Promise<'ambiguous' | 'released' | 'not_owner'> =>
        Promise.reject(new Error('/private/secret')),
    };
    await unlink(at('core.json'));
    expect(await repair()).toEqual({
      kind: 'incomplete',
      message: `Repair refused: ${unsafe} Startup claim release failed.`,
    });
    expect(onCleanupFailure).toHaveBeenCalledWith(
      'Endpoint repair startup claim release failed.',
    );
  });
});

it('has nothing to repair on Windows and touches nothing there', async () => {
  const claims = jest.fn(() => Promise.reject(new Error('must not acquire')));
  expect(
    await repairCanopyDaemonEndpoint({
      os: 'win32',
      dataRoot: '/does-not-exist',
      platform: createPlatformServices(
        'win32',
        createPlatformEndpointServices('win32'),
      ),
      claims,
    }),
  ).toEqual({ kind: 'noop', message: 'Nothing to repair on this platform.' });
  expect(claims).not.toHaveBeenCalled();
});
