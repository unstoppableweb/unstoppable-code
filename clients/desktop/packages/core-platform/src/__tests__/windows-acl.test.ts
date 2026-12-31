import { createWindowsClosureWitness } from '../supervision/windows-closure';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type * as Runtime from '@canopy/core-runtime';
import { createSecureFileServices } from '../secure-files';
import {
  readWindowsAcl,
  readWindowsAclSync,
  evaluateWindowsAcl,
  windowsAclEnvironment,
} from '../secure-files/windows-acl';

const USER = 'S-1-5-21-1-2-3-1001';
const nativeIt = process.platform === 'win32' ? it : it.skip;
const SID_COMMAND =
  '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value';
type Kind = Runtime.PlatformPermissionRequest['kind'];
type Ace = { readonly type: number; readonly sid: string | null };
const allow = (...sids: string[]): Ace[] =>
  sids.map((sid) => ({ type: 0, sid }));
const receipt = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    ...{ user: USER, owner: USER, reparse: false, directory: false },
    ...{ dacl: true, aces: allow(USER), ...overrides },
  });

let dir = '';
let target = '';
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'windows-acl-'));
  target = path.join(dir, 'token');
  await fs.writeFile(target, 'token');
  await fs.chmod(target, 0o644);
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const BASE = { kind: 'file', mode: 'owner-only', action: 'verify' } as const;
const check = (
  request: Partial<Runtime.PlatformPermissionRequest>,
  read: string | (() => unknown) = receipt(),
): Promise<Runtime.PlatformPermissionResult> =>
  createSecureFileServices('win32', {
    readWindowsAcl: async () => {
      if (typeof read === 'string') return read;
      await read();
      return receipt({ directory: request.kind === 'directory' });
    },
  }).permissions({ ...BASE, path: target, ...request });
const unread = (): never => {
  throw new Error('must not be read');
};

const OTHER = 'S-1-5-21-1-2-3-1002';
const EVERYONE = 'S-1-1-0';
const USERS = 'S-1-5-11';
const ADMINISTRATORS = 'S-1-5-32-544';
const privileged = allow(USER, 'S-1-5-18', ADMINISTRATORS);
const denyAll = { type: 1, sid: EVERYONE };
const conditional = { type: 9, sid: USER };
type Verdict = Runtime.PlatformPermissionCause | 'private' | string[];
const verdict = (result: Runtime.PlatformPermissionResult): unknown =>
  result.state === 'private'
    ? (result.accepted?.trustees ?? 'private')
    : result.cause;

describe('who else can open a private file on Windows', () => {
  it.each<[string, string, Verdict, Verdict?]>([
    ['only its owner', receipt(), 'private'],
    [
      'the system, with everyone denied',
      receipt({ aces: [...privileged, denyAll] }),
      'private',
    ],
    ['nobody', receipt({ aces: [] }), 'private'],
    [
      'signed-in users',
      receipt({ aces: allow(USER, USERS) }),
      'foreign_trustee',
      [USERS],
    ],
    [
      'other accounts, some twice',
      receipt({ aces: [...allow(OTHER, USER, EVERYONE, OTHER), denyAll] }),
      'foreign_trustee',
      [OTHER, EVERYONE],
    ],
    [
      'the account that owns it',
      receipt({ owner: OTHER, aces: allow(OTHER) }),
      'foreign_owner',
    ],
    ['the system owns it', receipt({ owner: 'S-1-5-18' }), 'foreign_owner'],
    [
      'Administrators own it, as an elevated run leaves it',
      receipt({ owner: ADMINISTRATORS, aces: [...privileged, denyAll] }),
      'elevated_default_owner',
    ],
    [
      'Administrators own it and anyone may open it',
      receipt({ owner: ADMINISTRATORS, dacl: false, aces: [] }),
      'foreign_owner',
    ],
    [
      'Administrators own it and share it',
      receipt({ owner: ADMINISTRATORS, aces: allow(USER, OTHER) }),
      'foreign_owner',
    ],
    ['everyone', receipt({ dacl: false, aces: [] }), 'null_dacl'],
    [
      'it leads elsewhere',
      receipt({ reparse: true, aces: allow(OTHER) }),
      'reparse_point',
    ],
    ['it is a folder', receipt({ directory: true }), 'wrong_kind'],
    ['a conditional rule', receipt({ aces: [conditional] }), 'unverifiable'],
    [
      'a conditional rule after another account',
      receipt({ aces: [...allow(OTHER), conditional] }),
      'foreign_trustee',
      'unverifiable',
    ],
    [
      'a rule for nobody',
      receipt({ aces: [{ type: 0, sid: null }] }),
      'unverifiable',
    ],
    ['an unknown user', receipt({ user: null }), 'unverifiable'],
    ['an answer cut short', '{"user":', 'unverifiable'],
    ['an answer of the wrong kind', '[]', 'unverifiable'],
  ])(
    '%s: judged the same by every check, and shared only on request',
    async (_name, text, strict, sharing = strict) => {
      expect(verdict(await check({}, text))).toEqual(strict);
      expect(verdict(await check({ foreignTrustees: 'refuse' }, text))).toEqual(
        strict,
      );
      expect(verdict(await check({ foreignTrustees: 'accept' }, text))).toEqual(
        sharing,
      );
      expect(verdict(evaluateWindowsAcl(text, 'file'))).toEqual(strict);
      expect(verdict(evaluateWindowsAcl(text, 'file', 'accept'))).toEqual(
        sharing,
      );
    },
  );

  it('names the account, and never changes permissions itself', async () => {
    const before = (await fs.stat(target)).mode;
    const shared = receipt({ aces: allow(USER, OTHER) });
    const refusal = {
      state: 'insecure',
      reason: `ACL grants access to ${OTHER}`,
      cause: 'foreign_trustee',
    };
    expect(await check({}, shared)).toEqual(refusal);
    expect(await check({ action: 'restrict' }, shared)).toEqual({
      ...refusal,
      reason: `${refusal.reason}; Windows ACLs are not repaired`,
    });
    expect(await check({ action: 'restrict' })).toEqual({ state: 'private' });
    expect((await fs.stat(target)).mode).toBe(before);
  });

  it('refuses a folder or second name for the file without reading further', async () => {
    expect(verdict(await check({ kind: 'directory' }, unread))).toBe(
      'wrong_kind',
    );
    await fs.link(target, path.join(dir, 'second'));
    for (const foreignTrustees of ['refuse', 'accept'] as const)
      expect(verdict(await check({ foreignTrustees }, unread))).toBe(
        'hard_link',
      );
  });

  const replace = async (): Promise<void> => {
    await fs.rename(target, path.join(dir, 'original'));
    await fs.writeFile(target, 'replacement');
  };
  const replaceFolder = async (): Promise<void> => {
    await fs.rename(target, path.join(dir, 'original'));
    await fs.mkdir(target);
  };
  it.each<[string, () => unknown, Verdict, 'file' | 'directory']>([
    [
      'gains a second name',
      (): Promise<void> => fs.link(target, path.join(dir, 'second')),
      'hard_link',
      'file',
    ],
    ['is replaced', replace, 'path_changed', 'file'],
    ['is a folder and is replaced', replaceFolder, 'path_changed', 'directory'],
    [
      'disappears',
      (): Promise<void> => fs.unlink(target),
      'unverifiable',
      'file',
    ],
    [
      'takes too long',
      (): Promise<never> => Promise.reject(new Error('timed out')),
      'unverifiable',
      'file',
    ],
  ])(
    'is not private when it %s during the check',
    async (_case, change, cause, kind) => {
      if (kind === 'directory') {
        await fs.unlink(target);
        await fs.mkdir(target);
      }
      expect(verdict(await check({ kind }, change))).toBe(cause);
    },
  );
});

it('runs the check with system modules only and no trace in the user profile', () => {
  const profile = 'C:\\temp\\acl-profile';
  for (const inherited of [
    {},
    Object.fromEntries(
      [
        'PSModulePath',
        'PSModuleAnalysisCachePath',
        'USERPROFILE',
        'HOME',
        'APPDATA',
        'LOCALAPPDATA',
      ].flatMap((name) => [
        [name, 'C:\\untrusted'],
        [name.toLowerCase(), 'C:\\untrusted'],
      ]),
    ),
  ])
    expect(
      windowsAclEnvironment(
        { ...inherited, Path: 'C:\\Windows\\System32' },
        'C:\\Windows',
        "it's $(x)",
        profile,
      ),
    ).toEqual({
      PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
      PSModuleAnalysisCachePath: 'NUL',
      Path: 'C:\\Windows\\System32',
      HOME: profile,
      USERPROFILE: profile,
      APPDATA: `${profile}\\AppData\\Roaming`,
      LOCALAPPDATA: `${profile}\\AppData\\Local`,
      CANOPY_SECURE_FILE_PATH: "it's $(x)",
    });
});

async function nativeAclFlow(): Promise<void> {
  const run = promisify(execFile);
  const system = path.win32.join(
    process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    'System32',
  );
  const icacls = path.win32.join(system, 'icacls.exe');
  const ps = path.win32.join(system, 'WindowsPowerShell/v1.0/powershell.exe');
  const identity = await run(ps, ['-NoProfile', '-Command', SID_COMMAND]);
  const sid = identity.stdout.trim();
  const sub = path.join(dir, "it's $(exit 7) [x]");
  const token = path.join(sub, 'token');
  await fs.mkdir(sub);
  await fs.writeFile(token, 'token');
  const secure = createSecureFileServices('win32');
  const result = (
    p: string,
    kind: Kind,
  ): Promise<Runtime.PlatformPermissionResult> =>
    secure.permissions({ ...BASE, path: p, kind });
  const fixtures = [
    [sub, 'directory', `*${sid}:(OI)(CI)F`],
    [token, 'file', `*${sid}:F`],
  ] as const;
  for (const [p, kind, grant] of fixtures) {
    await run(icacls, [p, '/setowner', `*${sid}`]);
    await run(icacls, [p, '/inheritance:r', '/grant:r', grant]);
    expect(await result(p, kind)).toEqual({ state: 'private' });
    expect(evaluateWindowsAcl(readWindowsAclSync(p), kind)).toEqual({
      state: 'private',
    });
  }
  const direct: unknown = JSON.parse(await readWindowsAcl(token));
  expect(direct).toMatchObject({ user: sid, owner: sid, directory: false });
  await run(icacls, [token, '/grant', '*S-1-5-11:R']);
  expect(evaluateWindowsAcl(readWindowsAclSync(token), 'file').state).toBe(
    'insecure',
  );
  expect(await result(token, 'file')).toEqual({
    state: 'insecure',
    reason: 'ACL grants access to S-1-5-11',
    cause: 'foreign_trustee',
  });
  const before = await run(icacls, [token]);
  expect(
    await secure.permissions({
      ...BASE,
      path: token,
      action: 'restrict',
      foreignTrustees: 'accept',
    }),
  ).toEqual({
    state: 'private',
    accepted: { cause: 'accepted_foreign_trustee', trustees: ['S-1-5-11'] },
  });
  expect((await run(icacls, [token])).stdout).toBe(before.stdout);
}

describe('on a real Windows computer', () => {
  jest.setTimeout(60_000);
  nativeIt('accepts a private ACL, rejects a broad grant', nativeAclFlow);

  nativeIt(
    'reads ACLs without creating a profile or cache under HOME',
    async () => {
      const home = path.join(dir, 'isolated-home');
      await fs.mkdir(home);
      const environment = process.env;
      const before = { ...process.env };
      Object.assign(process.env, {
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      });
      try {
        expect(await fs.readdir(home)).toEqual([]);
        expect(
          evaluateWindowsAcl(await readWindowsAcl(target), 'file').state,
        ).not.toBe('unverifiable');
        expect(
          evaluateWindowsAcl(readWindowsAclSync(target), 'file').state,
        ).not.toBe('unverifiable');
        expect(await fs.readdir(home)).toEqual([]);
      } finally {
        for (const key of Object.keys(process.env)) {
          if (!Object.hasOwn(before, key)) delete process.env[key];
        }
        Object.assign(process.env, before);
      }
      expect(process.env).toBe(environment);
      expect({ ...process.env }).toEqual(before);
    },
  );

  nativeIt('ignores inherited PowerShell 7 module paths', async () => {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    const core = path.win32.join(programFiles, 'PowerShell', '7', 'Modules');
    const installed = await fs.stat(core).then(
      (stats) => stats.isDirectory(),
      () => false,
    );
    if (!installed) {
      if (process.env.CI) {
        throw new Error(`PowerShell 7 modules missing at ${core}`);
      }
      // eslint-disable-next-line no-console -- a local skip must be visible.
      console.warn(`Skipped: PowerShell 7 modules missing at ${core}`);
      return;
    }
    const inherited = process.env.PSModulePath;
    const system = path.win32.join(
      process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
      'System32',
    );
    process.env.PSModulePath = [
      core,
      path.win32.join(system, 'WindowsPowerShell/v1.0/Modules'),
    ].join(';');
    try {
      await nativeAclFlow();
    } finally {
      if (inherited === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = inherited;
    }
  });
});

it('a check that could not start is not forgotten when the run is vouched for', async () => {
  const before = process.env.SystemRoot;
  const witness = createWindowsClosureWitness();
  process.env.SystemRoot = 'C:\\can4576-nonexistent-system-root';
  try {
    await witness.run(async () => {
      await expect(readWindowsAcl(target)).rejects.toThrow();
    });
    const report = witness.finalize();
    expect(report.started).toBe(1);
    expect(witness.accepts(report)).toBe(false);
  } finally {
    if (before === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = before;
  }
});
