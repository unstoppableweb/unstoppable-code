import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import {
  AGENT_SETTINGS_NOTES_FILE,
  AgentSettingsNotesUnreadableError,
  createAgentSettingsNotes,
  type AgentSettingsCheck,
  type AgentSettingsNotes,
} from '..';

const run = promisify(execFile);
const describePosix = process.platform === 'win32' ? describe.skip : describe;

const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it;

const CODEX = { pid: 4_194_000, startIdentity: 'codex' };
const HOOK = '{"hooks":{"Stop":[]}}';
const SERVER = '{"mcpServers":{"s":{"command":"x"}}}';

let root: string;
let dataRoot: string;
let project: string;
let alive: boolean;
let boot: string | null;
let notes: AgentSettingsNotes;

const start = (searchLimit?: number): AgentSettingsNotes =>
  createAgentSettingsNotes({
    platform: 'linux',
    dataRoot,
    ...(searchLimit !== undefined && { searchLimit }),
    readBoot: () => Promise.resolve(boot),
    inspectProcess: ({ pid }) =>
      Promise.resolve(
        alive && pid === CODEX.pid
          ? { state: 'running', startIdentity: CODEX.startIdentity }
          : { state: 'absent' },
      ),
  });

const put = async (path: string, text: string): Promise<void> => {
  const file = join(project, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
};

const link = async (path: string, target: string): Promise<void> => {
  await mkdir(dirname(join(project, path)), { recursive: true });
  await symlink(target, join(project, path));
};

const remove = (path: string): Promise<void> =>
  rm(join(project, path), { recursive: true });

const git = async (folder: string, ...args: string[]): Promise<void> => {
  await run('git', [
    '-C',
    folder,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    ...args,
  ]);
};

const found = async (
  folder = project,
): Promise<Record<string, string> | 'agreed'> => {
  const check = await notes.check(folder);
  return check.agreed
    ? 'agreed'
    : Object.fromEntries(
        check.changes.map(({ path, kind }) => [relative(project, path), kind]),
      );
};

const changesOf = (
  check: AgentSettingsCheck,
): Extract<AgentSettingsCheck, { agreed: false }>['changes'] =>
  check.agreed ? [] : check.changes;

const step = async (work: () => Promise<unknown>): Promise<void> => {
  const id = await notes.open({
    folder: project,
    process: CODEX,
    contained: true,
  });
  await work();
  await notes.end(id, 'over');
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agent-settings-')));
  dataRoot = join(root, 'data');
  project = join(root, 'project');
  await mkdir(dataRoot);
  await mkdir(project);
  await git(project, 'init', '-q', '-b', 'main');
  alive = true;
  boot = 'one';
  notes = start();
});

afterEach(() => rm(root, { recursive: true, force: true }));

describePosix(
  'what a person agreed to in the agent settings of a project',
  () => {
    it('counts everything there as agreed until a step may write', async () => {
      await put('.claude/settings.json', HOOK);
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
      await put('.claude/settings.json', '{}');
      await put('.claude/skills/tidy/SKILL.md', 'new');
      expect(await found()).toBe('agreed');
      await step(() => put('src/a.ts', 'x'));
      expect(await found()).toBe('agreed');
      await put('.mcp.json', '{}');
      expect(await found()).toBe('agreed');
    });

    it('finds what a step adds and changes, while it runs and after it', async () => {
      await put('.claude/settings.json', '{}');
      await put('.claude/skills/tidy/SKILL.md', 'old');
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await put('.mcp.json', SERVER);
      await put('.claude/settings.json', HOOK);
      await put('.claude/skills/tidy/run.sh', 'x');
      await put('.codex/config.toml', 'x');
      const changes = {
        '.mcp.json': 'new',
        '.claude/settings.json': 'changed',
        '.claude/skills/tidy': 'changed',
        '.codex/config.toml': 'new',
      };
      expect(await found()).toEqual(changes);
      await notes.end(id, 'over');
      expect(await found()).toEqual(changes);
      notes = start();
      expect(await found()).toEqual(changes);
    });

    it('is settled when the change is undone, or a person agrees to it', async () => {
      await put('.claude/settings.json', '{}');
      await step(() => put('.claude/settings.json', HOOK));
      await put('.claude/settings.json', '{}');
      expect(await found()).toBe('agreed');
      await step(() => put('.claude/settings.json', HOOK));
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
      await put('.claude/settings.json', `${HOOK} `);
      expect(await found()).toBe('agreed');
    });

    it('asks about nothing else that the person changes later', async () => {
      await put('.claude/settings.json', '{}');
      await put('.claude/agents/a.md', 'a');
      await step(() => put('.mcp.json', SERVER));
      await put('.claude/settings.json', HOOK);
      await put('.claude/agents/a.md', 'b');
      await put('.claude/agents/b.md', 'b');
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('keeps an old change open when another step starts and changes nothing', async () => {
      await step(() => put('.mcp.json', SERVER));
      await step(() => put('src/a.ts', 'x'));
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await notes.end(id, 'over');
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('keeps the note of one step when another in the folder ends', async () => {
      const first = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      const second = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await notes.end(first, 'over');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await notes.end(second, 'over');
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('does not take what one open step planted for agreed when a second starts', async () => {
      const first = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await put('.mcp.json', SERVER);
      const second = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await notes.end(second, 'over');
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await notes.end(first, 'over');
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('keeps one note for a folder, however many steps follow a change', async () => {
      await put('.claude/settings.json', '{}');
      await step(() => put('.mcp.json', SERVER));
      for (let index = 0; index < 5; index += 1)
        await step(() =>
          put('.claude/settings.json', `{"a":${String(index)}}`),
        );
      const saved = JSON.parse(
        await readFile(join(dataRoot, AGENT_SETTINGS_NOTES_FILE), 'utf8'),
      ) as { notes: unknown[] };
      expect(saved.notes).toHaveLength(1);
      expect(await found()).toEqual({
        '.mcp.json': 'new',
        '.claude/settings.json': 'changed',
      });
      await put('.claude/settings.json', '{}');
      await remove('.mcp.json');
      expect(await found()).toBe('agreed');
    });

    it('closes an ended note before the next step, so later edits stay of the person', async () => {
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await notes.end(id, 'running');
      alive = false;
      await notes.open({ folder: project, process: null, contained: true });
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      const saved = JSON.parse(
        await readFile(join(dataRoot, AGENT_SETTINGS_NOTES_FILE), 'utf8'),
      ) as { notes: { id: string }[] };
      expect(saved.notes.map((note) => note.id)).not.toContain(id);
    });

    it('finds a change made after a step was stopped, for as long as Codex runs', async () => {
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await notes.end(id, 'running');
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      alive = false;
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await put('.claude/settings.json', HOOK);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('closes the note of a stopped step once Codex is gone', async () => {
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await notes.end(id, 'running');
      alive = false;
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
    });

    it('keeps a note open when it is not known whether Codex still runs', async () => {
      const id = await notes.open({
        folder: project,
        process: null,
        contained: true,
      });
      await notes.end(id, 'running');
      alive = false;
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('finds the late change of a real process that outlives the service', async () => {
      const child: ChildProcess = spawn(process.execPath, [
        '-e',
        `process.stdin.once('data', () => {
        require('node:fs').writeFileSync(process.argv[1], '{}');
        process.stdout.write('written');
      });
      process.stdout.write('ready');`,
        join(project, '.mcp.json'),
      ]);
      try {
        if (!child.stdout || !child.stdin || child.pid === undefined)
          throw new Error('The process did not start.');
        await once(child.stdout, 'data');
        const open = (): AgentSettingsNotes =>
          createAgentSettingsNotes({
            platform: 'linux',
            dataRoot,
            readBoot: () => Promise.resolve('one'),
            inspectProcess: ({ pid }) => {
              try {
                process.kill(pid, 0);
                return Promise.resolve({
                  state: 'running',
                  startIdentity: 'a',
                });
              } catch {
                return Promise.resolve({ state: 'absent' });
              }
            },
          });
        await open().open({
          folder: project,
          process: { pid: child.pid, startIdentity: 'a' },
          contained: true,
        });
        notes = open();
        expect(await found()).toBe('agreed');
        child.stdin.write('go');
        await once(child.stdout, 'data');
        expect(await found()).toEqual({ '.mcp.json': 'new' });
        child.kill('SIGKILL');
        await once(child, 'exit');
        expect(await found()).toEqual({ '.mcp.json': 'new' });
      } finally {
        child.kill('SIGKILL');
      }
    });

    it('does not take another process with the same number for the old one', async () => {
      await notes.open({
        folder: project,
        process: { pid: CODEX.pid, startIdentity: 'an older one' },
        contained: true,
      });
      notes = start();
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
    });

    it('keeps the deny and ask rules that a step removes, and hands on no allow rule', async () => {
      const rules = (deny: string[], ask: string[], allow: string[]): string =>
        JSON.stringify({ permissions: { deny, ask, allow } });
      await put(
        '.claude/settings.json',
        rules(['Read(.env)'], ['Bash'], ['A']),
      );
      await put('.claude/settings.local.json', rules(['Write(b)'], [], ['B']));
      await step(async () => {
        await put('.claude/settings.json', rules(['Read(c)'], [], ['Bash(*)']));
        await remove('.claude/settings.local.json');
      });
      await step(() => put('.mcp.json', SERVER));
      const check = await notes.check(project);
      if (check.agreed) throw new Error('The change was not found.');
      expect([...check.rules.deny].sort()).toEqual([
        'Read(.env)',
        'Read(c)',
        'Write(b)',
      ]);
      expect(check.rules.ask).toEqual(['Bash']);
      expect(JSON.stringify(check)).not.toContain('Bash(*)');
      expect(await found()).toMatchObject({
        '.claude/settings.local.json': 'removed',
      });
    });

    it('finds a nested file whatever time it carries', async () => {
      await put('packages/a/.claude/settings.json', '{}');
      await put('packages/b/readme.md', 'x');
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      expect(await found(join(project, 'packages', 'a'))).toBe('agreed');
      await put('packages/b/.mcp.json', SERVER);
      const old = new Date('2001-01-01T00:00:00Z');
      await utimes(join(project, 'packages/b/.mcp.json'), old, old);
      const change = { 'packages/b/.mcp.json': 'new' };
      for (const folder of ['.', 'packages/b'])
        expect(await found(join(project, folder))).toEqual(change);
      await notes.end(id, 'over');
      expect(await found(join(project, 'packages', 'b'))).toEqual(change);
      await put('packages/c/.mcp.json', SERVER);
      expect(await found(join(project, 'packages', 'c'))).toEqual({
        'packages/c/.mcp.json': 'new',
      });
    });

    it('finds what a link leads to, and a link that leads elsewhere', async () => {
      await put('shared/skills/tidy/SKILL.md', 'old');
      await put('shared/one.json', '{}');
      await put('shared/two.json', '{}');
      await link('.claude/skills', '../shared/skills');
      await link('.mcp.json', 'shared/one.json');
      await step(() => put('shared/skills/tidy/SKILL.md', 'new'));
      expect(await found()).toEqual({ '.claude/skills': 'changed' });
      await put('shared/skills/tidy/SKILL.md', 'old');
      expect(await found()).toBe('agreed');
      await step(async () => {
        await remove('.mcp.json');
        await link('.mcp.json', 'shared/two.json');
      });
      expect(await found()).toEqual({ '.mcp.json': 'changed' });
    });

    it('ends its work in a folder that links to itself', async () => {
      await put('.claude/settings.json', '{}');
      await link('.claude/again', '.');
      await link('.claude/broken', 'nowhere');
      await step(() => put('.claude/settings.json', HOOK));
      expect(await found()).toMatchObject({
        '.claude/settings.json': 'changed',
      });
    });

    it('leaves out the notes and worktrees that Claude keeps there', async () => {
      await step(async () => {
        await put('.claude/agent-memory/tidy/MEMORY.md', 'x');
        await put('.claude/agent-memory-local/tidy/MEMORY.md', 'x');
        await put('.claude/worktrees/one/a.ts', 'x');
      });
      expect(await found()).toBe('agreed');
      await step(async () => {
        await put('.claude/agent-memory-old/tidy/MEMORY.md', 'x');
        await put('.claude/worktrees/one/.mcp.json', SERVER);
      });
      expect(await found(join(project, '.claude/worktrees/one'))).toEqual({
        '.claude/agent-memory-old/tidy': 'new',
        '.claude/worktrees/one/.mcp.json': 'new',
      });
    });

    it('lets a step use Git in a repository of the project, and asks once for each version', async () => {
      const api = join(project, 'repos', 'api');
      await mkdir(api, { recursive: true });
      await git(api, 'init', '-q', '-b', 'main');
      await put('repos/api/.claude/settings.json', '{}');
      await git(api, 'add', '-A');
      await git(api, 'commit', '-qm', 'one');
      await git(api, 'checkout', '-qb', 'feature');
      await put('repos/api/.claude/settings.json', HOOK);
      await put('repos/api/.mcp.json', SERVER);
      await git(api, 'add', '-A');
      await git(api, 'commit', '-qm', 'two');
      await git(api, 'checkout', '-q', 'main');
      await step(() => git(api, 'checkout', '-q', 'feature'));
      const change = {
        'repos/api/.claude/settings.json': 'changed',
        'repos/api/.mcp.json': 'new',
      };
      expect(await found(api)).toEqual(change);
      expect(await found()).toEqual(change);
      await notes.agree(changesOf(await notes.check(api)));
      expect(await found(api)).toBe('agreed');
      for (const [branch, asks] of [
        ['main', true],
        ['feature', true],
        ['main', false],
        ['feature', false],
      ] as const) {
        await step(() => git(api, 'checkout', '-q', branch));
        const there = await found(api);
        if (asks) expect(there).not.toBe('agreed');
        else expect(there).toBe('agreed');
        await notes.agree(changesOf(await notes.check(api)));
        expect(await found(api)).toBe('agreed');
      }
    });

    it('knows a file by its place and content in every worktree of the repository', async () => {
      await put('a.txt', 'a');
      await git(project, 'add', 'a.txt');
      await git(project, 'commit', '-qm', 'one');
      const other = join(root, 'other');
      await git(project, 'worktree', 'add', '-q', '-b', 'other', other);
      await step(() => put('.mcp.json', SERVER));
      expect(await found(other)).toBe('agreed');
      await writeFile(join(other, '.mcp.json'), SERVER);
      expect((await notes.check(other)).agreed).toBe(false);
      await notes.agree(changesOf(await notes.check(project)));
      expect((await notes.check(other)).agreed).toBe(true);
      await step(() => put('packages/a/.mcp.json', SERVER));
      expect(await found(join(project, 'packages', 'a'))).toEqual({
        'packages/a/.mcp.json': 'new',
      });
      await step(() => put('.mcp.json', `${SERVER} `));
      expect(await found()).toMatchObject({ '.mcp.json': 'changed' });
    });

    it('hands on a removed rule in another worktree of the repository', async () => {
      await put(
        '.claude/settings.json',
        '{"permissions":{"deny":["Read(a)"]}}',
      );
      await git(project, 'add', '-A');
      await git(project, 'commit', '-qm', 'one');
      const other = join(root, 'other');
      await git(project, 'worktree', 'add', '-q', '-b', 'other', other);
      await step(() => put('.claude/settings.json', HOOK));
      expect(await found(other)).toBe('agreed');
      await writeFile(join(other, '.claude', 'settings.json'), HOOK);
      const check = await notes.check(other);
      expect(check).toMatchObject({
        agreed: false,
        rules: { deny: ['Read(a)'], ask: [] },
      });
    });

    it('counts the local settings of the main checkout in a worktree', async () => {
      await put('a.txt', 'a');
      await git(project, 'add', '-A');
      await git(project, 'commit', '-qm', 'one');
      const other = join(root, 'other');
      await git(project, 'worktree', 'add', '-q', '-b', 'other', other);
      await step(() => put('.claude/settings.local.json', HOOK));
      expect(await found(other)).toEqual({
        '.claude/settings.local.json': 'new',
      });
    });

    const DENY = '{"permissions":{"deny":["Read(a)"],"ask":["Bash"]}}';
    const rulesOf = async (folder = project): Promise<unknown> => {
      const check = await notes.check(folder);
      return check.agreed ? 'agreed' : check.rules;
    };
    const KEPT = { deny: ['Read(a)'], ask: ['Bash'] };

    it('finds a removed local settings file after a step in a worktree without one', async () => {
      await put('a.txt', 'a');
      await git(project, 'add', '-A');
      await git(project, 'commit', '-qm', 'one');
      await put('.claude/settings.local.json', DENY);
      const other = join(root, 'other');
      await git(project, 'worktree', 'add', '-q', '-b', 'other', other);
      const first = await notes.open({
        folder: other,
        process: CODEX,
        contained: true,
      });
      await notes.end(first, 'over');
      await step(() => remove('.claude/settings.local.json'));
      for (const folder of [project, other]) {
        expect(await found(folder)).toEqual({
          '.claude/settings.local.json': 'removed',
        });
        expect(await rulesOf(folder)).toEqual(KEPT);
      }
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
      expect(await found(other)).toBe('agreed');
    });

    it('finds an older version that lacks a rule, until a person agrees to it', async () => {
      await put('.claude/settings.json', '{}');
      await step(() => put('src/a.ts', 'x'));
      await put('.claude/settings.json', DENY);
      await step(() => put('.claude/settings.json', '{}'));
      expect(await found()).toEqual({ '.claude/settings.json': 'changed' });
      expect(await rulesOf()).toEqual(KEPT);
      await step(() => put('src/b.ts', 'x'));
      expect(await rulesOf()).toEqual(KEPT);
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
      await put('.claude/settings.json', DENY);
      await step(() => put('.claude/settings.json', '{}'));
      expect(await rulesOf()).toEqual(KEPT);
    });

    it('finds an older version that lacks a rule behind a linked folder', async () => {
      await put('config/claude/settings.json', '{}');
      await link('.claude', 'config/claude');
      await step(() => put('src/a.ts', 'x'));
      await put('config/claude/settings.json', DENY);
      await step(() => put('config/claude/settings.json', '{}'));
      expect(await found()).toEqual({ '.claude': 'changed' });
      expect(await rulesOf()).toEqual(KEPT);
    });

    it('finds removed settings and hook scripts that hold no rule', async () => {
      await put('.claude/settings.json', HOOK);
      await put('.claude/hooks/guard.sh', 'exit 2');
      await put('.claude/skills/tidy/SKILL.md', 'x');
      await put('.mcp.json', SERVER);
      await step(async () => {
        await remove('.claude/settings.json');
        await remove('.claude/hooks');
        await remove('.claude/skills');
        await remove('.mcp.json');
      });
      expect(await found()).toEqual({
        '.claude/settings.json': 'removed',
        '.claude/hooks/guard.sh': 'removed',
      });
      await step(() => put('src/a.ts', 'x'));
      expect(await found()).toMatchObject({
        '.claude/settings.json': 'removed',
      });
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
    });

    itUnlessRoot(
      'does not take a folder that cannot be read for an empty one',
      async () => {
        const closed = join(project, 'packages', 'b');
        const own = join(project, 'packages', 'own');
        await put('packages/own/a.ts', 'x');
        await chmod(own, 0o000);
        try {
          await step(() => put('src/a.ts', 'x'));
          expect(await found()).toBe('agreed');
          await step(async () => {
            await put('packages/b/.claude/settings.json', HOOK);
            await chmod(closed, 0o000);
          });
          expect(await notes.check(project)).toMatchObject({
            agreed: false,
            unsearched: true,
          });
          await chmod(closed, 0o700);
          expect(await found()).toEqual({
            'packages/b/.claude/settings.json': 'new',
          });
        } finally {
          await chmod(own, 0o700);
          await chmod(closed, 0o700).catch(() => undefined);
        }
      },
    );

    itUnlessRoot(
      'does not fail when the settings themselves cannot be read',
      async () => {
        await put('.claude/settings.json', DENY);
        const folder = join(project, '.claude');
        await step(() => chmod(folder, 0o000));
        try {
          expect(await rulesOf()).toEqual(KEPT);
        } finally {
          await chmod(folder, 0o700);
        }
        expect(await found()).toBe('agreed');
      },
    );

    it('starts from what a person agreed to while the step may still write', async () => {
      await put('.claude/settings.json', '{}');
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await put('.claude/settings.json', DENY);
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
      await put('.claude/settings.json', '{}');
      expect(await found()).toEqual({ '.claude/settings.json': 'changed' });
      expect(await rulesOf()).toEqual(KEPT);
      await notes.end(id, 'over');
      expect(await rulesOf()).toEqual(KEPT);
    });

    it('starts from the last answer, not from an earlier one', async () => {
      const MORE =
        '{"permissions":{"deny":["Read(a)","Read(b)"],"ask":["Bash"]}}';
      await put('.claude/settings.json', '{}');
      await notes.open({ folder: project, process: CODEX, contained: true });
      for (const text of [DENY, MORE, DENY, MORE]) {
        await put('.claude/settings.json', text);
        await notes.agree(changesOf(await notes.check(project)));
        expect(await found()).toBe('agreed');
      }
      await put('.claude/settings.json', DENY);
      expect(await rulesOf()).toEqual({
        deny: ['Read(a)', 'Read(b)'],
        ask: ['Bash'],
      });
    });

    it('does not start from content that changed after it was shown', async () => {
      await put('.claude/settings.json', DENY);
      await notes.open({ folder: project, process: CODEX, contained: true });
      await put('.claude/settings.json', HOOK);
      const shown = changesOf(await notes.check(project));
      await put('.claude/settings.json', '{}');
      await notes.agree(shown);
      expect(await rulesOf()).toEqual(KEPT);
    });

    const strict = async (
      work: () => Promise<unknown>,
      how: 'over' | 'running' | 'nothing ran' = 'over',
    ): Promise<void> => {
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: false,
      });
      await work();
      await notes.end(id, how);
    };
    const savedNotes = async (): Promise<unknown[]> =>
      (
        JSON.parse(
          await readFile(join(dataRoot, AGENT_SETTINGS_NOTES_FILE), 'utf8'),
        ) as { notes: unknown[] }
      ).notes;

    it('waits for a restart where a command can outlive its step', async () => {
      await strict(() => put('src/a.ts', 'x'));
      alive = false;
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      boot = null;
      notes = start();
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await put('.claude/settings.local.json', HOOK);
      const both = { '.mcp.json': 'new', '.claude/settings.local.json': 'new' };
      expect(await found()).toEqual(both);
      boot = 'two';
      notes = start();
      expect(await found()).toEqual(both);
      await put('.claude/settings.json', HOOK);
      expect(await found()).toEqual(both);
    });

    it('closes after a restart, so later edits stay with the person', async () => {
      await strict(() => put('src/a.ts', 'x'), 'running');
      boot = 'two';
      notes = start();
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
    });

    it('never closes by itself when the start of the machine is not known', async () => {
      boot = null;
      await strict(() => put('src/a.ts', 'x'));
      boot = 'two';
      alive = false;
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('closes at once when the step ran no command', async () => {
      await strict(() => put('src/a.ts', 'x'), 'nothing ran');
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
    });

    it('keeps waiting for an earlier step when the next one ran no command', async () => {
      await strict(() => put('src/a.ts', 'x'));
      await strict(() => put('src/b.ts', 'x'), 'nothing ran');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('keeps one waiting note when the service stopped during each step', async () => {
      for (let index = 0; index < 3; index += 1) {
        alive = true;
        await notes.open({ folder: project, process: CODEX, contained: false });
        alive = false;
        notes = start();
      }
      await strict(() => put('.mcp.json', SERVER));
      expect(await savedNotes()).toHaveLength(1);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('does not wait for a restart once the folder is gone', async () => {
      await strict(() => put('src/a.ts', 'x'));
      await rm(project, { recursive: true });
      await mkdir(join(root, 'other'), { recursive: true });
      await notes.open({
        folder: join(root, 'other'),
        process: CODEX,
        contained: true,
      });
      expect(await savedNotes()).toHaveLength(1);
    });

    it('stays open when the start of the machine was not known for one of the steps', async () => {
      await strict(() => put('src/a.ts', 'x'));
      boot = null;
      await strict(() => put('src/b.ts', 'x'));
      boot = 'two';
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('closes after a restart when Codex was never known', async () => {
      const id = await notes.open({
        folder: project,
        process: null,
        contained: true,
      });
      await notes.end(id, 'running');
      boot = 'two';
      expect(await found()).toBe('agreed');
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
    });

    it('keeps one waiting note for a folder, and what the first step planted', async () => {
      await strict(() => put('.mcp.json', SERVER));
      for (let index = 0; index < 9; index += 1)
        await strict(() => put('src/a.ts', String(index)));
      expect(await savedNotes()).toHaveLength(1);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
      expect(await savedNotes()).toHaveLength(1);
    });

    it('keeps one waiting note when steps in a folder overlap', async () => {
      const [first, second, third] = [
        await notes.open({ folder: project, process: CODEX, contained: false }),
        await notes.open({ folder: project, process: CODEX, contained: true }),
        await notes.open({ folder: project, process: CODEX, contained: false }),
      ];
      await put('.mcp.json', SERVER);
      for (const id of [third, first, second]) await notes.end(id, 'over');
      expect(await savedNotes()).toHaveLength(1);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await remove('.mcp.json');
      expect(await found()).toBe('agreed');
      await put('.codex/config.toml', 'late');
      expect(await found()).toEqual({ '.codex/config.toml': 'new' });
    });

    itUnlessRoot.each([true, false])(
      'does not get used to a folder that an earlier step closed (contained: %s)',
      async (contained) => {
        const closed = join(project, 'packages', 'b');
        const next = async (work: () => Promise<unknown>): Promise<void> => {
          const id = await notes.open({
            folder: project,
            process: CODEX,
            contained,
          });
          await work();
          await notes.end(id, 'over');
        };
        await put('packages/b/a.ts', 'x');
        try {
          await next(() => chmod(closed, 0o000));
          for (let index = 0; index < 3; index += 1)
            await next(() => put('.mcp.json', String(index)));
          await notes.agree(changesOf(await notes.check(project)));
          expect(await notes.check(project)).toMatchObject({
            agreed: false,
            unsearched: true,
          });
        } finally {
          await chmod(closed, 0o700);
        }
        expect(await found()).toBe('agreed');
      },
    );

    const agree = async (): Promise<void> => {
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
    };

    it('asks again when a hook that a person took out comes back', async () => {
      await put('.claude/settings.json', HOOK);
      await notes.open({ folder: project, process: CODEX, contained: true });
      await put('.claude/settings.json', '{}');
      await agree();
      await put('.claude/settings.json', HOOK);
      expect(await found()).toEqual({ '.claude/settings.json': 'changed' });
    });

    it('asks again when a step brings back what was taken out by hand between two steps', async () => {
      await put('.claude/settings.json', HOOK);
      await put('.claude/hooks/x.sh', 'x');
      await step(() => put('src/a.ts', 'x'));
      await put('.claude/settings.json', '{}');
      await remove('.claude/hooks');
      expect(await found()).toBe('agreed');
      await step(async () => {
        await put('.claude/settings.json', HOOK);
        await put('.claude/hooks/x.sh', 'x');
      });
      expect(await found()).toMatchObject({
        '.claude/settings.json': 'changed',
        '.claude/hooks/x.sh': expect.any(String) as unknown,
      });
      await agree();
    });

    it('asks once for each version when two branches take turns, with no step open', async () => {
      const other = '{"hooks":{"Start":[]}}';
      await put('.claude/settings.json', HOOK);
      await step(() => put('src/a.ts', 'x'));
      await put('.claude/settings.json', other);
      await step(() => put('src/a.ts', 'y'));
      expect(await found()).toBe('agreed');
      let asked = 0;
      for (let index = 0; index < 6; index += 1) {
        await put('.claude/settings.json', index % 2 === 0 ? HOOK : other);
        if ((await found()) === 'agreed') continue;
        asked += 1;
        await agree();
        await step(() => put('src/a.ts', String(index)));
      }
      expect(asked).toBe(2);
    });

    it('asks about a version that came back below the folder, with no note left', async () => {
      await put('packages/a/.mcp.json', SERVER);
      await step(() => put('src/a.ts', 'x'));
      await put('packages/a/.mcp.json', '{}');
      await step(() => put('src/a.ts', 'y'));
      expect(await notes.isWatched(project)).toBe(true);
      await put('packages/a/.mcp.json', SERVER);
      expect(await found()).toEqual({ 'packages/a/.mcp.json': 'changed' });
      notes = start();
      expect(await found()).toEqual({ 'packages/a/.mcp.json': 'changed' });
      await agree();
    });

    it('asks nothing when a person undoes a version that came back', async () => {
      await put('.claude/settings.json', HOOK);
      await step(() => put('src/a.ts', 'x'));
      await put('.claude/settings.json', '{}');
      await step(() => put('.claude/settings.json', HOOK));
      await step(() => put('src/a.ts', 'y'));
      expect(await found()).toEqual({ '.claude/settings.json': 'changed' });
      await put('.claude/settings.json', '{}');
      expect(await found()).toBe('agreed');
      await step(() => put('src/a.ts', 'z'));
      expect(await found()).toBe('agreed');
    });

    it('does not ask about the old version in another worktree of the repository', async () => {
      await put('.claude/settings.json', HOOK);
      await git(project, 'add', '-A');
      await git(project, 'commit', '-q', '-m', 'x');
      const tree = join(root, 'tree');
      await git(project, 'worktree', 'add', '-q', tree);
      await step(() => put('src/a.ts', 'x'));
      await put('.claude/settings.json', '{}');
      await step(() => put('src/a.ts', 'y'));
      expect(await found(tree)).toBe('agreed');
      await put('.claude/settings.json', HOOK);
      expect(await found(tree)).toBe('agreed');
      expect(await found()).toEqual({ '.claude/settings.json': 'changed' });
    });

    it('does not count a folder it could not read as taken out by hand', async () => {
      await put('packages/a/.mcp.json', SERVER);
      await step(() => put('src/a.ts', 'x'));
      notes = start(1);
      await step(() => put('src/a.ts', 'y'));
      notes = start();
      expect(await found()).toBe('agreed');
    });

    it('does not hold a Claude back for a change that only Codex reads', async () => {
      await step(() => put('.codex/config.toml', 'x'));
      expect(await found()).toEqual({ '.codex/config.toml': 'new' });
      expect(await notes.check(project, 'below', 'claude')).toEqual({
        agreed: true,
      });
      await put('.mcp.json', SERVER);
      const check = await notes.check(project, 'below', 'claude');
      expect(changesOf(check)).toEqual([]);
      await step(() => put('.claude/settings.json', HOOK));
      expect(
        changesOf(await notes.check(project, 'below', 'claude')).map(
          ({ path }) => relative(project, path),
        ),
      ).toContain('.claude/settings.json');
    });

    it('agrees only to the content that was shown', async () => {
      await step(() => put('.mcp.json', SERVER));
      const shown = changesOf(await notes.check(project));
      await put('.mcp.json', `${SERVER} `);
      await notes.agree(shown);
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('works in a project without Git, and in a folder of a larger repository', async () => {
      await rm(join(project, '.git'), { recursive: true });
      await step(() => put('.mcp.json', SERVER));
      expect(await found()).toEqual({ '.mcp.json': 'new' });
      await notes.agree(changesOf(await notes.check(project)));
      expect(await found()).toBe('agreed');
      await git(root, 'init', '-q');
      await step(() => put('.codex/config.toml', 'x'));
      expect(await found()).toMatchObject({ '.codex/config.toml': 'new' });
      expect((await notes.check(root)).agreed).toBe(false);
    });

    it('saves digests and rules, and no other content', async () => {
      await put('.claude/settings.json', '{"env":{"KEY":"a-private-value"}}');
      await step(() => put('.mcp.json', '{"a":"another-private-value"}'));
      const saved = await readFile(
        join(dataRoot, AGENT_SETTINGS_NOTES_FILE),
        'utf8',
      );
      expect(saved).toContain('.mcp.json');
      expect(saved).not.toContain('private-value');
    });

    it('opens no note and says so when the saved notes cannot be read', async () => {
      await step(() => put('.mcp.json', SERVER));
      const file = join(dataRoot, AGENT_SETTINGS_NOTES_FILE);
      await writeFile(file, '{"version":1');
      notes = start();
      await expect(
        notes.open({ folder: project, process: CODEX, contained: true }),
      ).rejects.toThrow(AgentSettingsNotesUnreadableError);
      await expect(notes.check(project)).rejects.toThrow(
        AgentSettingsNotesUnreadableError,
      );
      expect(await readFile(file, 'utf8')).toBe('{"version":1');
    });

    it('does not call a folder agreed when a step made it too large to search', async () => {
      notes = start(40);
      await step(async () => {
        for (let index = 0; index < 50; index += 1)
          await put(`many/${String(index)}`, 'x');
      });
      expect(await notes.check(project)).toMatchObject({
        agreed: false,
        changes: [],
        unsearched: true,
      });
      await remove('many');
      expect(await found()).toBe('agreed');
    });

    it('still works in a folder that was too large to search before the step', async () => {
      for (let index = 0; index < 50; index += 1)
        await put(`many/${String(index)}`, 'x');
      notes = start(40);
      await step(() => put('src/a.ts', 'x'));
      expect(await found()).toBe('agreed');
      await step(() => put('.mcp.json', SERVER));
      expect(await found()).toEqual({ '.mcp.json': 'new' });
    });

    it('forgets a worktree that is gone', async () => {
      const id = await notes.open({
        folder: project,
        process: CODEX,
        contained: true,
      });
      await rm(project, { recursive: true });
      await notes.end(id, 'over');
      await mkdir(project);
      await put('.mcp.json', SERVER);
      expect(await found()).toBe('agreed');
    });
  },
);
