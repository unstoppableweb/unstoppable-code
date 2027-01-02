import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitReadRunner } from '../git-read/runner';

type Selected = Parameters<
  ReturnType<typeof createGitReadRunner>['checkIgnoredPathsSelected']
>[0];

const os = process.platform === 'darwin' ? 'darwin' : 'linux';
const posix = process.platform === 'win32' ? describe.skip : describe;
const runner = createGitReadRunner({ os });
let base = '';

const folder = (): string => mkdtempSync(join(base, 'dir-'));
const paths = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `p${i}`);
const settle = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: base,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CEILING_DIRECTORIES: base,
    ...extra,
  };
}

function repository(gitignore: string, fsmonitor = ''): string {
  const repo = folder();
  const env = gitEnv();
  execFileSync('git', ['init', '-q', repo], { env });
  writeFileSync(join(repo, '.gitignore'), gitignore);
  execFileSync('git', ['-C', repo, 'add', '.gitignore'], { env });
  if (fsmonitor)
    execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', fsmonitor], {
      env,
    });
  return repo;
}

function fakeGit(body = 'cat "$in"'): {
  file: string;
  dir: string;
  chunks: () => string[];
} {
  const dir = folder();
  const file = join(dir, 'git');
  const log = `${dir}.log`;
  writeFileSync(
    file,
    `#!/bin/sh
in="${log}.$$.in"
cat > "$in"
echo $(tr -cd '\\000' < "$in" | wc -c) >> "${log}"
call=$(wc -l < "${log}" | tr -d ' ')
${body}
`,
    { mode: 0o755 },
  );
  return {
    file,
    dir,
    chunks: () =>
      existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
  };
}

const request = (overrides: Partial<Selected>): Selected => ({
  cwd: base,
  paths: ['x'],
  environment: gitEnv(),
  deadlineAt: performance.now() + 10_000,
  signal: new AbortController().signal,
  executableForChunk: () => new Promise(() => undefined),
  ...overrides,
});

beforeAll(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'git-read-ignore-'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

posix('ignored paths, asked of a stand-in Git', () => {
  it('asks in chunks of 5,000 with the Git selected for each, and joins the answers', async () => {
    const git = fakeGit();
    const none = fakeGit('echo ignored-output; exit 1');
    const chosen = { executable: git.file, version: 'git version 2.47.1' };
    const events: unknown[] = [];
    const input = paths(10_001);
    const deadlineAt = performance.now() + 10_000;
    const result = await runner.checkIgnoredPathsSelected(
      request({
        paths: input,
        deadlineAt,
        executableForChunk: (chunk, _signal, at) => {
          events.push(['select', chunk, at === deadlineAt]);
          return Promise.resolve(chunk === 1 ? none.file : chosen);
        },
        onChunkStarted: (chunk, selected) => {
          events.push(['start', chunk, { ...selected }]);
          throw new Error('observer');
        },
      }),
    );
    expect(result).toEqual(new Set([...input.slice(0, 5000), 'p10000']));
    expect([git.chunks(), none.chunks()]).toEqual([['5000', '1'], ['5000']]);
    expect(events).toEqual([
      ['select', 0, true],
      ['start', 0, chosen],
      ['select', 1, true],
      ['start', 1, { executable: none.file, version: undefined }],
      ['select', 2, true],
      ['start', 2, chosen],
    ]);
  });

  it('starts nothing for no paths', async () => {
    const executableForChunk = jest.fn();
    await expect(
      runner.checkIgnoredPathsSelected(
        request({ paths: [], executableForChunk }),
      ),
    ).resolves.toEqual(new Set());
    const git = fakeGit();
    await runner.checkIgnoredPathsWith(git.file, base, [], gitEnv());
    expect(git.chunks()).toEqual([]);
    expect(executableForChunk).not.toHaveBeenCalled();
  });

  it('keeps odd names exactly as Git printed them', async () => {
    const { file } = fakeGit(
      "printf 'a\\000\\000 b \\000caf\\303\\251\\000\\377\\000line\\nbreak\\000'",
    );
    await expect(
      runner.checkIgnoredPathsWith(file, base, ['x'], gitEnv()),
    ).resolves.toEqual(new Set(['a', ' b ', 'café', '\ufffd', 'line\nbreak']));
  });

  it.each<[string, string, object]>([
    ['exits 128', 'exit 128', { code: 'exit_status', exitCode: 128 }],
    [
      'is killed',
      'kill -9 $$',
      { code: 'exit_status', exitCode: null, signal: 'SIGKILL' },
    ],
    [
      'prints over 8 MiB',
      'head -c 8388609 /dev/zero',
      { code: 'output_limit', stream: 'stdout' },
    ],
  ])('gives no partial answer when a later chunk %s', async (...row) => {
    const [, failure, error] = row;
    const git = fakeGit(`if [ "$call" = 2 ]; then ${failure}; fi; cat "$in"`);
    expect(
      await settle(
        runner.checkIgnoredPathsWith(git.file, base, paths(15_000), gitEnv()),
      ),
    ).toMatchObject({ error });
    expect(git.chunks()).toEqual(['5000', '5000']);
  });

  it('gives no partial answer when a later selection fails', async () => {
    const git = fakeGit();
    const error = new Error('saved path unreadable');
    expect(
      await settle(
        runner.checkIgnoredPathsSelected(
          request({
            paths: paths(12_000),
            executableForChunk: (chunk) => {
              if (chunk === 1) throw error;
              return Promise.resolve(git.file);
            },
          }),
        ),
      ),
    ).toEqual({ error });
    expect(git.chunks()).toEqual(['5000']);
  });

  it('finds Git through the supplied PATH and never in the repository', async () => {
    const git = fakeGit('printf "%s\\000" "$(pwd -P)"');
    const ask = (cwd: string, PATH: string): Promise<unknown> =>
      settle(runner.checkIgnoredPathsWith('git', cwd, ['x'], gitEnv({ PATH })));
    expect(await ask(base, `${git.dir}:/usr/bin:/bin`)).toEqual({
      value: new Set([base]),
    });
    expect(await ask(git.dir, `:.:${folder()}`)).toMatchObject({
      error: { code: 'command_not_found' },
    });
    expect(git.chunks()).toEqual(['1']);
  });

  it.each(['request', 'host'])(
    'stops a selection when the %s is cancelled',
    async (source) => {
      const controller = new AbortController();
      const error = new Error(source);
      const own = createGitReadRunner({
        os,
        hostSignal: source === 'host' ? controller.signal : undefined,
      });
      const signals: AbortSignal[] = [];
      const ask = (): Promise<unknown> =>
        settle(
          own.checkIgnoredPathsSelected(
            request({
              ...(source === 'request' && { signal: controller.signal }),
              executableForChunk: (_chunk, signal) => {
                signals.push(signal);
                setImmediate(() => controller.abort(error));
                return new Promise(() => undefined);
              },
            }),
          ),
        );
      expect(await ask()).toEqual({ error });
      expect(signals[0]?.reason).toBe(error);
      expect(await own.whenIdle(AbortSignal.abort())).toBe('idle');
      expect(await ask()).toEqual({ error });
      expect(signals).toHaveLength(1);
    },
  );

  it('stops a running chunk and every later one when the request is cancelled', async () => {
    const git = fakeGit('sleep 30');
    const controller = new AbortController();
    const error = new Error('by client');
    const work = settle(
      runner.checkIgnoredPathsWith(
        git.file,
        base,
        paths(6000),
        gitEnv(),
        controller.signal,
      ),
    );
    for (let waits = 0; git.chunks()[0] !== '5000'; waits += 1) {
      if (waits === 1_000) throw new Error('Git never started');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort(error);
    expect(await work).toEqual({ error });
    expect(git.chunks()).toEqual(['5000']);
  });

  it('starts no chunk that was cancelled after its selection', async () => {
    const git = fakeGit();
    const controller = new AbortController();
    const error = new Error('after selection');
    const onChunkStarted = jest.fn();
    expect(
      await settle(
        runner.checkIgnoredPathsSelected(
          request({
            signal: controller.signal,
            executableForChunk: () =>
              Promise.resolve({
                get executable(): string {
                  controller.abort(error);
                  return git.file;
                },
                version: 'git version 2.47.1',
              }),
            onChunkStarted,
          }),
        ),
      ),
    ).toEqual({ error });
    expect(onChunkStarted).not.toHaveBeenCalled();
    expect(git.chunks()).toEqual([]);
  });

  it('holds selections and chunks to one deadline', async () => {
    const quick = createGitReadRunner({
      os,
      timing: { requestDeadlineMs: 1200, cleanupReserveMs: 300 },
    });
    const git = fakeGit('sleep 0.4; cat "$in"');
    const expired = { error: { code: 'deadline_exceeded' } };
    let begun = performance.now();
    expect(
      await settle(
        quick.checkIgnoredPathsWith(git.file, base, paths(25_000), gitEnv()),
      ),
    ).toMatchObject(expired);
    expect(performance.now() - begun).toBeLessThan(1400);

    begun = performance.now();
    expect(
      await settle(
        quick.checkIgnoredPathsSelected(request({ deadlineAt: begun + 900 })),
      ),
    ).toMatchObject(expired);
    expect(performance.now() - begun).toBeGreaterThanOrEqual(550);
    expect(performance.now() - begun).toBeLessThan(900);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a deadline that is not a number', { deadlineAt: Number.NaN }],
    ['no selector', { executableForChunk: undefined }],
    ['no signal', { signal: undefined }],
    ['a path that is not text', { paths: [1] }],
    ['a relative folder', { cwd: 'relative' }],
    ['a non-text variable', { environment: { PATH: '/usr/bin', A: 1 } }],
    ['Windows without SystemRoot', { environment: { PATH: 'C:\\Windows' } }],
    [
      'Windows with only a quoted relative PATH',
      { environment: { SystemRoot: 'C:\\Windows', PATH: '"bin;C:\\Git"' } },
    ],
  ])('refuses %s before selecting', async (...[name, overrides]) => {
    const windows = name.startsWith('Windows');
    const executableForChunk = jest.fn();
    const own = createGitReadRunner({ os: windows ? 'win32' : os });
    const work = own.checkIgnoredPathsSelected(
      Object.assign(
        request({ executableForChunk }),
        windows ? { cwd: 'C:\\repo' } : {},
        overrides,
      ),
    );
    expect(await settle(work)).toMatchObject({
      error: { code: 'invalid_request' },
    });
    expect(executableForChunk).not.toHaveBeenCalled();
  });

  it.each([
    ['', 'invalid_request'],
    ['./git', 'invalid_request'],
    ['absent-git', 'command_not_found'],
    ['/absent/git', 'ENOENT'],
  ])('reports no start for the unusable Git %p', async (selected, code) => {
    const onChunkStarted = jest.fn();
    expect(
      await settle(
        runner.checkIgnoredPathsSelected(
          request({
            executableForChunk: () => Promise.resolve(selected),
            onChunkStarted,
          }),
        ),
      ),
    ).toMatchObject({ error: { code } });
    expect(onChunkStarted).not.toHaveBeenCalled();
  });
});

posix('ignored paths, asked of the installed Git', () => {
  const ask = (
    repo: string,
    input: readonly string[],
    env = gitEnv(),
  ): Promise<unknown> =>
    settle(runner.checkIgnoredPathsWith('git', repo, input, env));

  it('fails rather than answering when Git cannot read the request', async () => {
    const long = paths(5000).map((name) => `${name}-${'x'.repeat(900)}`);
    expect(await ask(folder(), long)).toMatchObject({
      error: { code: 'EPIPE' },
    });
    expect(await ask(repository(''), ['../outside'])).toMatchObject({
      error: { code: 'exit_status', exitCode: 128 },
    });
  });

  it('leaves no file descriptors open', async () => {
    const repo = repository('*.log\n');
    const open = (): number =>
      readdirSync(os === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
    await ask(repo, ['a.log']);
    const before = open();
    for (let i = 0; i < 20; i += 1) await ask(repo, ['a.log']);
    expect(open()).toBeLessThanOrEqual(before);
  });

  it('answers while a file monitor hook leaves a process behind, away from the host group', async () => {
    const marker = join(base, 'hook.marker');
    const hook = join(folder(), 'hook.sh');
    writeFileSync(
      hook,
      `#!/bin/sh\nps -o pgid= -p $$ > "${marker}"\nsleep 30 </dev/null >/dev/null &\nprintf '/\\000'\n`,
      { mode: 0o755 },
    );
    const answer = await ask(repository('*.log\n', hook), ['a.log', 'b']);
    const group = Number(readFileSync(marker, 'utf8'));
    const own = Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)]),
    );
    try {
      expect(answer).toEqual({ value: new Set(['a.log']) });
      expect(group).toBeGreaterThan(1);
      expect(group).not.toBe(own);
      expect(process.kill(-group, 0)).toBe(true);
    } finally {
      if (group > 1 && group !== own) process.kill(-group, 'SIGKILL');
    }
  });

  it('obeys Git variables only when they were supplied', async () => {
    const dir = folder();
    mkdirSync(join(dir, 'git'));
    writeFileSync(join(dir, 'git', 'ignore'), '*.secret\n');
    const repo = repository('');
    const env = gitEnv({ GIT_CONFIG_GLOBAL: '' });
    delete env.GIT_CONFIG_GLOBAL;
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
    try {
      expect(await ask(repo, ['a.secret'], env)).toEqual({ value: new Set() });
      expect(
        await ask(repo, ['a.secret'], { ...env, XDG_CONFIG_HOME: dir }),
      ).toEqual({ value: new Set(['a.secret']) });
    } finally {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
    }
  });
});
