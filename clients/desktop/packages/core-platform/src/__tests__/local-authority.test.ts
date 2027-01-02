import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
  observeLocalAuthorityRelocation,
  type LocalAuthorityObservation,
} from '../local-authority';
import {
  WINDOWS_PROCESS_FILE,
  windowsPrincipalObserver,
} from '../supervision/windows-process';

const expectedAuthority = (
  brandId: string,
  canonicalDataRoot: string,
  principal: readonly [string, string | number],
): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        'canopy.local-authority',
        1,
        brandId,
        canonicalDataRoot,
        principal,
      ]),
    )
    .digest('hex');

describe('the identity that owns local data', () => {
  const SID = 'S-1-5-21-3623811015-3361044348-30300820-1013';
  const posix = process.platform === 'win32' ? it.skip : it;
  let root: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'authority-')));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const user = (
    uid: number | undefined,
    platform = 'linux',
  ): LocalAuthorityObservation => ({
    platform,
    getuid: () => uid,
    windowsPrincipal: () => Promise.resolve(SID),
  });
  const account = (sid: string): LocalAuthorityObservation => ({
    platform: 'win32',
    getuid: () => 501,
    windowsPrincipal: () => Promise.resolve(sid),
  });
  const derive = async (
    observation?: LocalAuthorityObservation,
    dataRoot = root,
    brandId = 'canopy',
  ): Promise<string> => {
    const input = { brandId, dataRoot };
    const identity = await deriveLocalAuthorityIdentity(input, observation);
    expect(identity.canonicalDataRoot).toBe(await realpath(dataRoot));
    return identity.authorityId;
  };

  it('stays the same across releases for the same user, folder and app', async () => {
    for (const platform of ['darwin', 'linux'])
      expect(await derive(user(501, platform))).toBe(
        expectedAuthority('canopy', root, ['posix-uid', 501]),
      );
    for (const sid of [
      SID,
      'S-1-0',
      'S-1-281474976710655',
      `S-1-5${'-4294967295'.repeat(15)}`,
    ])
      expect(await derive(account(sid))).toBe(
        expectedAuthority('canopy', root, ['windows-sid', sid]),
      );
  });

  it('differs for another user, folder or app', async () => {
    const folder = join(root, 'path');
    await mkdir(folder);
    await mkdir(`${folder}1`);
    const ids = [
      await derive(user(12), folder),
      await derive(user(2), `${folder}1`),
      await derive(user(0), folder),
      await derive(user(12), root),
      await derive(user(12), folder, 'canop'),
      await derive(account(SID), folder),
      await derive(account('S-1-5-18'), folder),
      await derive(account(SID), root),
      await derive(account(SID), folder, 'canopy-dev'),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  posix('is the same through a link and in a new process', async () => {
    const alias = join(root, 'alias');
    await symlink(root, alias);
    const expected = await derive();
    expect(expected).toBe(await derive(user(process.getuid?.())));
    expect(await derive(undefined, `${alias}/`)).toBe(expected);
    const source = pathToFileURL(join(__dirname, '../local-authority.ts')).href;
    const script = `import { deriveLocalAuthorityIdentity } from ${JSON.stringify(source)}; process.stdout.write((await deriveLocalAuthorityIdentity({ brandId: 'canopy', dataRoot: process.argv[1] })).authorityId);`;
    const { stdout } = await promisify(execFile)(process.execPath, [
      ...['--import', 'tsx', '--input-type=module', '-e', script, root],
    ]);
    expect(stdout).toBe(expected);
  });

  posix('moves to a new folder for the same user', async () => {
    const move = {
      brandId: 'canopy',
      installationId: 'installation-1',
      sourceRoot: join(root, 'old'),
      destinationRoot: join(root, 'new'),
    };
    await mkdir(move.sourceRoot);
    const transition = await observeLocalAuthorityRelocation(move, user(501));
    expect(transition).toMatchObject({
      from: {
        authorityId: await derive(user(501), move.sourceRoot),
        canonicalDataRoot: move.sourceRoot,
      },
      to: {
        authorityId: expectedAuthority('canopy', move.destinationRoot, [
          'posix-uid',
          501,
        ]),
        canonicalDataRoot: move.destinationRoot,
      },
    });
    await mkdir(join(root, 'taken'));
    for (const [change, code] of [
      [{ destinationRoot: join(root, 'taken') }, 'invalid_root'],
      [{ brandId: 'Canopy' }, 'invalid_brand'],
      [{ sourceRoot: join(root, 'absent') }, 'invalid_root'],
      [{ destinationRoot: 'relative' }, 'invalid_root'],
      [{ destinationRoot: `${root}/a/../new` }, 'invalid_root'],
      [{ destinationRoot: move.sourceRoot }, 'invalid_root'],
    ] as const)
      await expect(
        observeLocalAuthorityRelocation({ ...move, ...change }, user(501)),
      ).rejects.toMatchObject({ code });
    await expect(
      observeLocalAuthorityRelocation(move, user(undefined)),
    ).rejects.toMatchObject({ code: 'principal_unavailable' });
  });

  it.each(['', ' ', 'Canopy', 'canopy\u0000', 'a/b'])(
    'is refused for the app name %j',
    async (brandId) => {
      await expect(derive(user(1), root, brandId)).rejects.toMatchObject({
        code: 'invalid_brand',
      });
    },
  );

  it('is refused for a folder that is unclear, missing or a file', async () => {
    const file = join(root, 'file');
    await writeFile(file, 'x');
    for (const observation of [user(1), account(SID)])
      for (const [dataRoot, rootCause] of [
        ['', undefined],
        ['relative', undefined],
        [`${root}\u0000`, undefined],
        [file, undefined],
        [join(root, 'absent'), 'root_missing'],
      ] as const)
        await expect(derive(observation, dataRoot)).rejects.toMatchObject({
          code: 'invalid_root',
          rootCause,
        });
  });

  const failing = (): never => {
    throw new Error(SID);
  };
  it.each<[string, LocalAuthorityObservation]>([
    ...[undefined, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
      (uid): [string, LocalAuthorityObservation] => [`${uid}`, user(uid)],
    ),
    ['unreadable', { ...user(1), getuid: failing }],
    ['on an unknown system', user(1, 'freebsd')],
    ['unobserved on Windows', { platform: 'win32', getuid: (): number => 0 }],
    [
      'unreadable on Windows',
      {
        ...account(SID),
        windowsPrincipal: (): Promise<never> => Promise.reject(Error(SID)),
      },
    ],
    ['failing on Windows', { ...account(SID), windowsPrincipal: failing }],
    ...[
      '',
      's-1-5-18',
      'S-1-5-018',
      'S-01-5-18',
      'S-2-5-18',
      'S-1-0x5-18',
      'S-1-5-+18',
      ' S-1-5-18',
      'S-1-5-18 ',
      'S-1-5-18\n',
      'S-1-5-18-',
      'S-1-5--18',
      'S-1-5-١٨',
      'S-1-281474976710656',
      'S-1-5-4294967296',
      `S-1-5${'-1'.repeat(16)}`,
      `canopy-principal-v1 ${SID}`,
    ].map((sid): [string, LocalAuthorityObservation] => [
      JSON.stringify(sid),
      account(sid),
    ]),
  ])('is refused for a user that is %s', async (_name, observation) => {
    await expect(derive(observation)).rejects.toMatchObject({
      code: 'principal_unavailable',
      message: 'Local authority identity unavailable: principal_unavailable.',
    });
  });
});

const ROOT = join(__dirname, '../../../..');
const HELPER_DIR =
  process.platform === 'win32' && process.arch === 'arm64'
    ? '.cache/bin/win32-arm64'
    : '.cache/bin/win32-x64';
const HELPER = join(ROOT, HELPER_DIR, WINDOWS_PROCESS_FILE);
const run = promisify(execFile);
const onWindows = process.platform === 'win32' ? describe : describe.skip;
onWindows('Windows host authority with the shipped helper', () => {
  let root: string;
  let sid: string;
  beforeAll(async () => {
    await run(
      process.execPath,
      [join(ROOT, 'scripts/build-windows-process-identity.mjs')],
      { cwd: ROOT, windowsHide: true, timeout: 240_000, maxBuffer: 1 << 20 },
    );
    const whoami = await run(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'),
      ['/user', '/fo', 'csv', '/nh'],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    );
    sid = /,"(S-1-[0-9-]+)"\s*$/.exec(whoami.stdout)?.[1] ?? '';
    expect(sid).toMatch(/^S-1-/);
  }, 600_000);
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'authority-')));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));
  const fixed = (): LocalAuthorityObservation => ({
    platform: 'win32',
    getuid: () => undefined,
    windowsPrincipal: () => Promise.resolve(sid),
  });

  it('agrees across fresh processes, restarts and canonical root aliases', async () => {
    const alias = join(root, 'alias');
    const target = join(root, 'Target');
    await mkdir(target);
    await symlink(target, alias, 'junction');
    const canonical = await realpath(target);
    const expected = {
      authorityId: expectedAuthority('canopy', canonical, ['windows-sid', sid]),
      canonicalDataRoot: canonical,
    };
    const local = join(__dirname, '../local-authority.ts');
    const helper = join(__dirname, '../supervision/windows-process.ts');
    const script = `import { deriveLocalAuthorityIdentity, hostLocalAuthorityObservation } from ${JSON.stringify(pathToFileURL(local).href)}; import { windowsPrincipalObserver } from ${JSON.stringify(pathToFileURL(helper).href)}; process.stdout.write(JSON.stringify(await deriveLocalAuthorityIdentity({brandId:'canopy',dataRoot:process.argv[1]}, hostLocalAuthorityObservation(windowsPrincipalObserver(process.argv[2])))));`;
    for (const dataRoot of [
      target,
      alias,
      `${alias}\\`,
      target.toUpperCase(),
      target.replaceAll('\\', '/'),
    ]) {
      const { stdout } = await run(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          script,
          dataRoot,
          HELPER,
        ],
        { cwd: ROOT, windowsHide: true, timeout: 60_000 },
      );
      expect(JSON.parse(stdout)).toEqual(expected);
    }
  }, 120_000);

  it('refuses roots outside drive or UNC form even when they resolve', async () => {
    const drive = root.slice(0, 2);
    const file = join(root, 'file');
    await writeFile(file, 'x');
    for (const dataRoot of [
      `\\\\?\\${root}`,
      `\\\\.\\${root}`,
      '\\\\.\\pipe\\canopy',
      `${drive}relative`,
      root.slice(2),
      'relative',
      join(root, 'absent'),
      file,
      `${root}\u0000`,
    ])
      await expect(
        deriveLocalAuthorityIdentity({ brandId: 'canopy', dataRoot }, fixed()),
      ).rejects.toMatchObject({ code: 'invalid_root' });
  });

  it('refuses an untrusted helper location as principal_unavailable', async () => {
    for (const file of [
      join(root, WINDOWS_PROCESS_FILE),
      join(ROOT, '.cache/bin/win32-x64/other.exe'),
      `.cache\\bin\\win32-x64\\${WINDOWS_PROCESS_FILE}`,
    ])
      await expect(
        deriveLocalAuthorityIdentity(
          { brandId: 'canopy', dataRoot: root },
          hostLocalAuthorityObservation(windowsPrincipalObserver(file)),
        ),
      ).rejects.toMatchObject({ code: 'principal_unavailable' });
  });
});
