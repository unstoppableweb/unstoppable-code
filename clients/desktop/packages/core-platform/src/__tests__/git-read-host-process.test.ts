import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as paths from 'node:path';
import { dirname, join } from 'node:path';
import { createDirectoryReadPreferenceSource } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';
import {
  createReadOnlyDirectoryInputs,
  GitIgnoreHostError,
} from '@canopy/core-runtime/node/filesystem/read-only-directory-inputs';
import { createFileIndexingMatchPolicy } from '../file-indexing';
import {
  createGitReadHostWith,
  type GitReadHost,
  type GitReadHostOptions,
  type GitReadHostSeams,
} from '../git-read/host';
import { createGitReadRunner } from '../git-read/runner';
import { createWindowsClosureWitness } from '../supervision/windows-closure';

const windows = process.platform === 'win32';
const OS = process.platform === 'darwin' ? 'darwin' : 'linux';
const STOPPED = { state: 'stopped' };

let base = '';
let serial = 0;
let shell = '';

jest.setTimeout(120_000);

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const end = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > end) throw new Error(`Not met within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fresh(name: string): string {
  const dir = join(base, `${name}-${(serial += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function script(file: string, body: string): string {
  writeFileSync(file, `#!/bin/sh\n[ "$1" = __warm__ ] && exit 0\n${body}\n`);
  chmodSync(file, 0o755);
  execFileSync(file, ['__warm__']);
  return file;
}

const read = (file: string): string =>
  existsSync(file) ? readFileSync(file, 'utf8') : '';

function fakeGit(
  name: string,
  { version = 'echo git version 2.45.0', run = '' } = {},
): { file: string; calls: (kind: string) => number } {
  const dir = fresh(`git-${name}`);
  const log = join(dir, 'calls.log');
  mkdirSync(join(dir, 'bin'));
  const file = script(
    join(dir, 'bin', 'git'),
    `echo "$1" >> "${log}"
case "$1" in
  --version) ${version}; exit 0;;
  -c) exit 0;;
  check-ignore) ${run || 'cat > /dev/null'}; printf '${name}\\000'; exit 0;;
  ls-files) ${run || ':'}; printf '${name}/\\000'; exit 0;;
esac
exit 3`,
  );
  const calls = (kind: string): number =>
    read(log)
      .split('\n')
      .filter((line) => line === kind).length;
  return { file, calls };
}

const loginShell = (loginPath: string): string => {
  const marker = OS === 'linux' ? '__CANOPY_LOGIN_PATH__' : '';
  const file = join(fresh('shell'), 'login-shell');
  return script(file, `printf '%s\\n' '${marker}${loginPath}'`);
};

const snapshot = (
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> => ({
  PATH: '/usr/bin:/bin',
  HOME: join(base, 'home'),
  LANG: 'C',
  TMPDIR: join(base, 'tmp'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CEILING_DIRECTORIES: base,
  SHELL: (shell ||= loginShell('/usr/bin:/bin')),
  ...extra,
});

const host = (
  environment = snapshot(),
  seams: GitReadHostSeams = {},
  options: Partial<GitReadHostOptions> = {},
): GitReadHost =>
  createGitReadHostWith(
    { os: OS, environment, probeDirectory: join(base, 'data'), ...options },
    { arch: 'x64', ...seams },
  );

const check = (
  target: GitReadHost,
  root: string,
  relativePaths: readonly string[],
  saved: string | (() => string),
  signal = new AbortController().signal,
): Promise<Set<string>> =>
  target.port.checkIgnoredPaths({
    root,
    relativePaths,
    readSavedExecutablePath: () =>
      Promise.resolve(typeof saved === 'string' ? saved : saved()),
    signal,
  });

const list = (
  target: GitReadHost,
  root: string,
  saved: string,
  signal = new AbortController().signal,
): Promise<string[]> =>
  target.port.listIgnoredPathEntries({
    root,
    readSavedExecutablePath: () => Promise.resolve(saved),
    signal,
  });

const stop = (
  target: GitReadHost,
  signal = AbortSignal.timeout(8_000),
): Promise<unknown> => target.stop(signal);

const failure = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'succeeded',
    (error: unknown) => error,
  );

const many = Array.from({ length: 5001 }, (_, index) => `p${index}.log`);

beforeAll(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'git-read-host-'));
  for (const dir of ['home', 'tmp', 'data']) mkdirSync(join(base, dir));
});
afterAll(() => {
  const options = { recursive: true, force: true, maxRetries: 5 };
  rmSync(base, { ...options, retryDelay: 200 });
});

(windows ? describe.skip : describe)('ignored files', () => {
  let git = '';
  const run = (repo: string, ...args: string[]): Buffer =>
    execFileSync('git', ['-C', repo, ...args], {
      env: { ...process.env, ...snapshot() },
    });
  function repository(gitignore: string): string {
    const repo = fresh('repo');
    run(repo, 'init', '-q');
    writeFileSync(join(repo, '.gitignore'), gitignore);
    return repo;
  }
  beforeAll(() => {
    const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' });
    git = realpathSync(join(execPath.trim(), 'git'));
  });

  it('follow every rule Git has, and are listed as Git lists them', async () => {
    const composed = 'caf\u00e9.txt';
    const repo = repository(`*.log\n!keep.log\nbuild/\n${composed}\n`);
    for (const dir of ['sub', 'build/deep'])
      mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, 'sub/.gitignore'), '*.tmp\n!important.tmp\n');
    writeFileSync(join(repo, '.git/info/exclude'), '*.excluded\n');
    const home = fresh('home');
    writeFileSync(join(home, 'excludes'), '*.home\n');
    writeFileSync(
      join(home, '.gitconfig'),
      `[core]\n\texcludesFile = ${join(home, 'excludes')}\n`,
    );
    for (const file of ['a.log', 'keep.log', 'new\nline.log', 'tracked.log'])
      writeFileSync(join(repo, file), '');
    writeFileSync(join(repo, 'build/deep/out.js'), '');
    run(repo, 'add', '-f', 'tracked.log');
    const ignored = [
      ...['a.log', 'new\nline.log', 'sub/x.tmp', 'sub/b.log'],
      ...['a.excluded', 'x.home', composed],
    ];
    const kept = [
      ...['keep.log', 'sub/important.tmp', 'tracked.log', 'b'],
      'cafe\u0301.txt',
    ];
    const environment = snapshot({ HOME: home, GIT_CONFIG_GLOBAL: undefined });
    const target = host(environment);
    await expect(
      check(target, repo, [...ignored, ...kept], git),
    ).resolves.toEqual(new Set(ignored));
    const listed = await list(target, repo, git);
    expect(listed.sort()).toEqual(['a.log', 'build/', 'new\nline.log']);
    await expect(check(target, repo, many, git)).resolves.toEqual(
      new Set(many),
    );
    await expect(list(target, fresh('no-repo'), git)).rejects.toEqual(
      new GitIgnoreHostError('exit_status'),
    );
    for (const ignorecase of ['true', 'false']) {
      run(repo, 'config', 'core.ignorecase', ignorecase);
      const found = await check(target, repo, ['BUILD/q'], git);
      expect(found.size).toBe(ignorecase === 'true' ? 1 : 0);
    }
    await expect(stop(target)).resolves.toEqual(STOPPED);
  });

  it('are checked with a newly saved Git from the next batch on', async () => {
    const [a, b] = [fakeGit('A'), fakeGit('B')];
    const saved = [a.file];
    await expect(
      check(host(), fresh('root'), many, () => saved.pop() ?? b.file),
    ).resolves.toEqual(new Set(['A', 'B']));
    expect([a, b].map(({ calls }) => calls('check-ignore'))).toEqual([1, 1]);
  });

  it.each([
    ['checking', 'check-ignore', check],
    [
      'listing',
      'ls-files',
      (
        target: GitReadHost,
        root: string,
        _paths: readonly string[],
        saved: string,
        signal?: AbortSignal,
      ): Promise<string[]> => list(target, root, saved, signal),
    ],
  ] as const)(
    '%s can be cancelled, and ends when the app stops',
    async (_name, kind, work) => {
      const slow = fakeGit('slow', { run: 'exec sleep 30' });
      const start = (
        target: GitReadHost,
        signal?: AbortSignal,
      ): Promise<unknown> =>
        failure(work(target, fresh('root'), ['x'], slow.file, signal));
      const target = host();
      const leaving = new AbortController();
      const reason = { client: 'gone' };
      const cancelled = start(target, leaving.signal);
      await until(() => slow.calls(kind) === 1);
      leaving.abort(reason);
      expect(await cancelled).toBe(reason);
      expect(target.lastFailure()).toBeNull();
      const stopped = new GitIgnoreHostError('stopped');
      const ended = start(target);
      await until(() => slow.calls(kind) === 2);
      await expect(stop(target)).resolves.toEqual(STOPPED);
      expect(await ended).toEqual(stopped);
      expect(await start(target)).toEqual(stopped);
      const other = host();
      const pending = start(other);
      await until(() => slow.calls(kind) === 3);
      await expect(stop(other, AbortSignal.abort())).resolves.toEqual({
        state: 'cleanup_unconfirmed',
      });
      expect(await pending).toEqual(stopped);
    },
  );

  it('refuse a malformed request', async () => {
    const { port } = host();
    const request = { root: base, readSavedExecutablePath: 'x' };
    await expect(
      Reflect.apply(port.listIgnoredPathEntries, undefined, [request]),
    ).rejects.toEqual(new GitIgnoreHostError('invalid_request'));
  });

  it('time out while Git is slow to find, and use it once found', async () => {
    const cold = fakeGit('cold', {
      version: 'sleep 1.5; echo git version 2.45.0',
    });
    const PATH = `${dirname(cold.file)}:/usr/bin:/bin`;
    const target = host(snapshot({ PATH, SHELL: loginShell(PATH) }), {
      timing: { requestDeadlineMs: 1_000 },
      runner: { timing: { cleanupReserveMs: 200 } },
    });
    const root = fresh('root');
    await expect(check(target, root, ['x'], '')).rejects.toEqual(
      new GitIgnoreHostError('deadline_exceeded'),
    );
    expect(target.lastFailure()).toBe('deadline_exceeded');
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await expect(check(target, root, ['x'], '')).resolves.toEqual(
      new Set(['cold']),
    );
    expect(cold.calls('--version')).toBe(1);
  });

  it('use the Git on the path of the user on other Linux computers', async () => {
    const fake = fakeGit('own-path');
    const PATH = `${dirname(fake.file)}:/usr/bin:/bin`;
    const target = host(snapshot({ PATH }), { arch: 'ppc64' }, { os: 'linux' });
    await expect(
      check(target, fresh('root'), ['x'], '/ignored/saved'),
    ).resolves.toEqual(new Set(['own-path']));
    expect(fake.calls('--version')).toBe(0);
  });

  it('leave the repository, home and data folders untouched', async () => {
    const git = fakeGit('readonly');
    const [data, scratch, home, repo] = ['data', 'scratch', 'home', 'repo'].map(
      fresh,
    );
    writeFileSync(join(repo, '.gitignore'), '*.log\n');
    writeFileSync(
      join(data, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: { gitExecutablePath: ` ${git.file} ` },
      }),
    );
    const state = (): unknown[] =>
      [data, scratch, home, repo].flatMap((root) =>
        ['.', ...readdirSync(root, { recursive: true })].map((name) => {
          const file = join(root, String(name));
          const { mode, mtimeMs, size } = lstatSync(file);
          return root === scratch ? file : { file, mode, mtimeMs, size };
        }),
      );
    const before = state();
    const environment = snapshot({ HOME: home, TMPDIR: scratch });
    const target = host(environment, {}, { probeDirectory: data });
    const inputs = createReadOnlyDirectoryInputs({
      preferences: createDirectoryReadPreferenceSource({
        canonicalDataRoot: data,
        paths,
      }),
      matchPolicy: createFileIndexingMatchPolicy(OS),
      git: target.port,
    });
    const options = await inputs.readOptions(new AbortController().signal);
    await expect(
      options.gitIgnore.checkIgnoredPaths(repo, ['a.log']),
    ).resolves.toEqual(new Set(['readonly']));
    await expect(stop(target)).resolves.toEqual(STOPPED);
    expect(state()).toEqual(before);
  });
});

(windows ? describe.skip : describe)('Git on Windows', () => {
  const environment = {
    SystemRoot: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32',
  };
  const windowsGit = (
    file: string,
    version: string,
    log: string,
    { probe = '', run = '/bin/cat > /dev/null; exit 1' } = {},
  ): string =>
    script(
      file,
      `if [ "$1 $2" = "-c core.fsmonitor=false" ]; then shift 2; fi
case "$1" in
  --version) echo v >> "${log}"; ${probe} echo "git version ${version}"; exit 0;;
  check-ignore) ${run};;
esac
exit 3`,
    );
  const slashed = (options: Partial<GitReadHostOptions> = {}): object => ({
    os: 'win32',
    probeDirectory: `/${join(base, 'data')}`,
    ...options,
  });

  it.each(['succeeds', 'fails'])(
    'reports a cancelled Git still being stopped, and when that %s',
    async (outcome) => {
      const dir = fresh('win32');
      const started = join(dir, 'pid');
      const run = `echo $$ > "${started}"; exec /bin/sleep 30`;
      const file = windowsGit(join(dir, 'git.exe'), '2.45.0', started, { run });
      const reports: unknown[] = [];
      let finish = (): void => undefined;
      const kill = (): Promise<string> =>
        new Promise((resolve, reject) => {
          finish = (): void =>
            outcome === 'fails' ? reject(new Error('late')) : resolve('');
        });
      const target = host(
        environment,
        {
          runner: {
            operations: { run: kill },
            timing: { drainMs: 50, cleanupReserveMs: 400 },
          },
        },
        slashed({ onCleanupReport: (report) => void reports.push(report) }),
      );
      const leaving = new AbortController();
      const reason = new Error('client gone');
      const root = `/${fresh('root')}`;
      const pending = failure(
        check(target, root, ['x'], `/${file}`, leaving.signal),
      );
      await until(() => /^\d+\n$/m.test(read(started)));
      const pid = Number(/^\d+$/m.exec(read(started))?.[0]);
      try {
        leaving.abort(reason);
        expect(await pending).toBe(reason);
        const unconfirmed = { kind: 'kill', outcome: 'cleanup_unconfirmed' };
        expect(reports).toEqual([unconfirmed]);
        if (outcome === 'fails') {
          finish();
          await until(() => reports.length === 2);
          expect(reports[1]).toEqual({ kind: 'kill', outcome: 'failed' });
          await expect(stop(target, AbortSignal.timeout(300))).resolves.toEqual(
            { state: 'cleanup_unconfirmed' },
          );
        } else {
          const stopping = stop(target);
          process.kill(pid, 'SIGKILL');
          finish();
          await expect(stopping).resolves.toEqual(STOPPED);
          expect(reports).toHaveLength(1);
        }
      } finally {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          expect(error).toHaveProperty('code', 'ESRCH');
        }
      }
    },
  );

  it.each([
    ['stays the same', -1, true],
    ['is replaced while it is checked', 0, false],
    ['is replaced once chosen', 1, false],
    ['is replaced after being used', 2, false],
  ])(
    'vouches for the run only if the program %s',
    async (_name, at, accepted) => {
      const dir = fresh('win32');
      const installed = join(dir, 'git.exe');
      const log = join(dir, 'log');
      const other = windowsGit(join(dir, 'other.exe'), '2.35.1.windows.1', log);
      const probe = at === 0 ? `/bin/mv "${other}" "${installed}";` : '';
      windowsGit(installed, '2.47.1.windows.2', log, { probe });
      let selections = 0;
      const witness = createWindowsClosureWitness();
      await witness.run(async () => {
        const target = host(
          environment,
          {
            createRunner: (options) => {
              const runner = createGitReadRunner(options);
              return {
                ...runner,
                checkIgnoredPathsSelected: (request): Promise<Set<string>> =>
                  runner.checkIgnoredPathsSelected({
                    ...request,
                    executableForChunk: async (...args) => {
                      const chosen = await request.executableForChunk(...args);
                      if ((selections += 1) === at)
                        renameSync(other, installed);
                      return chosen;
                    },
                  }),
              };
            },
          },
          slashed(),
        );
        const root = `/${fresh('root')}`;
        const uses = at === 2 || accepted ? 2 : 1;
        for (let use = 0; use < uses; use += 1)
          await expect(
            check(target, root, ['x'], `/${installed}`),
          ).resolves.toEqual(new Set());
        await expect(stop(target)).resolves.toEqual(STOPPED);
      });
      expect(witness.accepts(witness.finalize())).toBe(accepted);
      expect(read(log)).toBe('v\n');
    },
  );
});

(windows ? describe : describe.skip)(
  'createGitReadHost: planted binaries (native Windows)',
  () => {
    const settle = (work: Promise<unknown>): Promise<unknown> =>
      work.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );

    it('never runs a where.exe planted in the probe directory or a where.exe or git.exe planted in the repository root', async () => {
      const dir = mkdtempSync(
        join(realpathSync(tmpdir()), 'git-read-host-win-'),
      );
      try {
        const repo = join(dir, 'repo');
        const data = join(dir, 'data');
        mkdirSync(data);
        execFileSync('git', ['init', '-q', repo], {
          env: Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
          ),
          windowsHide: true,
        });
        writeFileSync(join(repo, '.gitignore'), '*.log\n');
        const marker = join(dir, 'planted-ran');
        const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv0);\n`;
        const plant = (cwd: string, names: readonly string[]): void => {
          for (const name of names)
            writeFileSync(join(cwd, name), readFileSync(process.execPath));
          writeFileSync(join(cwd, 'git'), script);
          writeFileSync(join(cwd, 'check-ignore'), script);
        };
        plant(data, ['where.exe']);
        plant(repo, ['where.exe', 'git.exe']);
        const environment: Record<string, string | undefined> = {
          ...process.env,
        };
        const target = createGitReadHostWith(
          { os: 'win32', environment, probeDirectory: data },
          {},
        );
        const outcome = await settle(
          target.port.checkIgnoredPaths({
            root: repo,
            relativePaths: ['a.log', 'b.txt'],
            readSavedExecutablePath: () => Promise.resolve(''),
            signal: new AbortController().signal,
          }),
        );
        expect(existsSync(marker)).toBe(false);
        expect(outcome).toEqual({ value: new Set(['a.log']) });
        await expect(target.stop(AbortSignal.timeout(8_000))).resolves.toEqual({
          state: 'stopped',
        });
      } finally {
        rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        });
      }
    });
  },
);
