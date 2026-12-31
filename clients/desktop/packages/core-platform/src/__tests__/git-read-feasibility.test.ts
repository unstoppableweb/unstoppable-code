import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createGitReadHost } from '../git-read/host';
import { createGitReadRunner } from '../git-read/runner';
import { hostOperatingSystem } from '../host-platform';
import { createChildServices } from '../supervision/child';

const os = hostOperatingSystem() ?? 'linux';
const supported = os !== 'linux' || process.arch === 'x64';

(supported ? describe : describe.skip)(`Git on this ${os} computer`, () => {
  jest.setTimeout(180_000);
  let dir = '';
  const folder = (name: string): string => {
    const target = join(dir, name);
    mkdirSync(target, { recursive: true });
    return target;
  };
  const appEnvironment = (
    overrides: Record<string, string> = {},
  ): Record<string, string | undefined> => {
    const source = { ...process.env, ...overrides };
    return createChildServices(os).childEnvironment({ source });
  };

  beforeAll(() => {
    dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'git-on-host-'));
  });
  afterAll(() => {
    const options = { recursive: true, force: true, maxRetries: 5 };
    rmSync(dir, { ...options, retryDelay: 200 });
  });

  it('can be looked up with the commands of the system', async () => {
    const uid = process.getuid?.() ?? 0;
    const commands = {
      darwin: [{ kind: 'macos-login-shell-path' }],
      linux: [
        { kind: 'getent-passwd', uid },
        { kind: 'linux-login-shell-path', shell: '/bin/bash' },
      ],
      win32: [{ kind: 'where-git' }],
    } as const;
    for (const command of commands[os]) {
      const output = await createGitReadRunner({ os }).run(command, {
        cwd: folder('lookup'),
        environment: Object.fromEntries(
          Object.entries(appEnvironment()).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, value]],
          ),
        ),
        deadlineAt: performance.now() + 30_000,
      });
      expect(output.signal).toBeNull();
      if (os === 'win32') {
        const found = output.stdout.split(/\r?\n/).filter(Boolean);
        expect([0, 1]).toContain(output.code);
        expect(found.every((line) => isAbsolute(line))).toBe(true);
      } else {
        expect(output.code).toBe(0);
        expect(output.stdout).toMatch(/\//);
      }
    }
  });

  it('is found without a saved choice and follows the settings of the user', async () => {
    const home = folder('home');
    const xdg = folder('xdg');
    const repo = folder('repo');
    execFileSync('git', ['init', '-q', repo], {
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
      ),
      windowsHide: true,
    });
    writeFileSync(join(home, 'excludes'), '*.home\n');
    writeFileSync(
      join(home, '.gitconfig'),
      `[core]\n\texcludesFile = "${join(home, 'excludes').replace(/\\/g, '/')}"\n`,
    );
    writeFileSync(join(folder('xdg/git'), 'ignore'), '*.xdg\n');
    const ignored = async (
      overrides: Record<string, string>,
    ): Promise<string[]> => {
      const host = createGitReadHost({
        os,
        environment: appEnvironment(overrides),
        probeDirectory: folder('data'),
      });
      const paths = await host.port.checkIgnoredPaths({
        root: repo,
        relativePaths: ['a.home', 'a.xdg', 'a.kept'],
        readSavedExecutablePath: () => Promise.resolve(''),
        signal: new AbortController().signal,
      });
      const [selected] = host.selections().selections;
      expect(isAbsolute(selected?.executable ?? '')).toBe(true);
      await expect(host.stop(AbortSignal.timeout(10_000))).resolves.toEqual({
        state: 'stopped',
      });
      return [...paths];
    };
    expect(await ignored({ HOME: home, USERPROFILE: home })).toEqual([
      'a.home',
    ]);
    if (os === 'linux')
      expect(
        await ignored({ HOME: folder('empty'), XDG_CONFIG_HOME: xdg }),
      ).toEqual(['a.xdg']);
  });
});
