import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AGENT_SETTINGS_NOTES_FILE,
  type AgentSettingsNotes,
  CLAUDE_SETTINGS_CHANGED,
  type ClaudeFolderSettings,
  type ClaudeSessionSettings,
  type ClaudeStartOptions,
  createAgentSettingsNotes,
  createClaudeSessionSettings,
  createClaudeSettingsGate,
  agentSettingsNoticeText,
  withheldSettingsText,
  withoutProjectSettings,
} from '..';
import { UNREAD } from '../read-settings';

const CODEX = { pid: 4_242, startIdentity: 'codex' };
const ALLOW_HERE =
  'To allow the change, open this chat in the app on the computer where the project is, look at the files, and allow them above the message box.';
const HOOK = '{"hooks":{"Stop":[]}}';
const ALL_SOURCES: ClaudeStartOptions = {
  settingSources: ['user', 'project', 'local'],
  settings: { permissions: { deny: ['Own'], allow: ['Mine'] } },
  env: { A: '1' },
};

let root: string;
let project: string;
let dataRoot: string;
let notes: AgentSettingsNotes;

const put = async (path: string, content: string): Promise<void> => {
  const file = join(project, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
};

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    'git',
    ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
    { cwd, stdio: 'ignore' },
  );
};

const openStep = (folder = project): Promise<string> =>
  notes.open({ folder, process: CODEX, contained: true });

const startClaude = (folder = project): Promise<ClaudeFolderSettings> =>
  createClaudeSettingsGate(notes).open(folder);

type Hooks = Record<string, { hooks: (() => Promise<object>)[] }[]>;

const ask = async (
  options: ClaudeStartOptions,
  event: 'ConfigChange' | 'PreToolUse',
): Promise<object | undefined> => {
  const hooks = (options.hooks ?? {}) as Hooks;
  return hooks[event]?.[0]?.hooks[0]?.();
};

const DENIED = {
  continue: false,
  stopReason: CLAUDE_SETTINGS_CHANGED,
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: CLAUDE_SETTINGS_CHANGED,
  },
};
const BLOCKED = { decision: 'block', reason: CLAUDE_SETTINGS_CHANGED };

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'claude-start-')));
  project = join(root, 'project');
  dataRoot = join(root, 'data');
  await mkdir(project, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  git(project, 'init', '-q');
  git(project, 'commit', '-q', '--allow-empty', '-m', 'x');
  notes = createAgentSettingsNotes({
    platform: 'linux',
    dataRoot,
    inspectProcess: () =>
      Promise.resolve({
        state: 'running',
        startIdentity: CODEX.startIdentity,
      }),
    readBoot: () => Promise.resolve('one'),
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('how Claude starts in a project whose agent settings a person agreed to', () => {
  it('loads the settings of the project as before when nothing changed', async () => {
    await put('.claude/settings.json', HOOK);
    const claude = await startClaude();
    const options = claude.apply(ALL_SOURCES, () => undefined);
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
    expect(options.settings).toBe(ALL_SOURCES.settings);
    expect(claude.withheld()).toBeUndefined();
    expect(await ask(options, 'ConfigChange')).toEqual({});
    expect(await ask(options, 'PreToolUse')).toEqual({});
  });

  it('starts without them after a change, with the rules of before and now', async () => {
    await put('.claude/settings.json', '{"permissions":{"deny":["Read(a)"]}}');
    const id = await openStep();
    await put(
      '.claude/settings.json',
      '{"permissions":{"ask":["Bash(b)"],"allow":["Bash"]}}',
    );
    await notes.end(id, 'over');
    const claude = await startClaude();
    const options = claude.apply(ALL_SOURCES, () => undefined);
    expect(options).toEqual({
      settingSources: ['user'],
      additionalDirectories: [project],
      env: { A: '1', CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' },
      settings: {
        permissions: {
          deny: ['Own', 'Read(a)'],
          allow: ['Mine'],
          ask: ['Bash(b)'],
        },
      },
    });
    expect(claude.withheld()?.changes).toMatchObject([
      { path: join(project, '.claude/settings.json'), kind: 'changed' },
    ]);
  });

  it('gives a rule that starts at the settings its full path', async () => {
    const deny = [
      'Read(/sub/x)',
      'Edit(/**)',
      'Read(//etc/y)',
      'Read(./z)',
      'Read(~/z)',
      'Read(z)',
      'Bash(/usr/bin/rm *)',
      'WebFetch(domain:a)',
    ];
    await put(
      '.claude/settings.json',
      JSON.stringify({ permissions: { deny } }),
    );
    await openStep();
    await put('.mcp.json', '{}');
    const { rules } = (await startClaude()).withheld() ?? {};
    expect(rules?.deny).toEqual([
      `Read(/${project}/sub/x)`,
      `Edit(/${project}/**)`,
      ...deny.slice(2),
    ]);
  });

  it('gives a rule of the main checkout the path of this worktree too', async () => {
    await put(
      '.claude/settings.local.json',
      '{"permissions":{"deny":["Read(/x)"]}}',
    );
    const tree = join(root, 'tree');
    git(project, 'worktree', 'add', '-q', tree);
    await openStep(tree);
    await mkdir(join(tree, '.claude'));
    await writeFile(join(tree, '.claude/settings.json'), HOOK);
    const { rules } = (await startClaude(tree)).withheld() ?? {};
    expect(rules?.deny).toEqual([`Read(/${project}/x)`, `Read(/${tree}/x)`]);
  });

  it('leaves a start alone that loads nothing of the project', async () => {
    await openStep();
    await put('.mcp.json', '{}');
    const claude = await startClaude();
    const own: ClaudeStartOptions = { settingSources: ['user'] };
    expect(claude.apply(own, () => undefined)).toBe(own);
    expect(withoutProjectSettings({}, project, { deny: [], ask: [] })).toEqual({
      settingSources: ['user'],
      additionalDirectories: [project],
      env: expect.objectContaining({
        CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
      }) as unknown,
      settings: { permissions: {} },
    });
  });

  it.each([
    ['ConfigChange', BLOCKED],
    ['PreToolUse', DENIED],
  ] as const)(
    'stops a running Claude once when a change shows at %s',
    async (event, refused) => {
      const changed = jest.fn();
      const claude = await startClaude();
      const options = claude.apply(ALL_SOURCES, changed);
      await openStep();
      expect(await ask(options, event)).toEqual({});
      await put('.claude/settings.json', HOOK);
      expect(await ask(options, event)).toEqual(refused);
      expect(await ask(options, event)).toEqual(refused);
      expect(await ask(options, 'ConfigChange')).toEqual(BLOCKED);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(claude.apply(ALL_SOURCES, changed).hooks).toBeUndefined();
    },
  );

  it('looks below the folder at a settings change, not at each tool call', async () => {
    const claude = await startClaude();
    const options = claude.apply(ALL_SOURCES, () => undefined);
    await openStep();
    await put('packages/a/.claude/settings.json', HOOK);
    expect(await ask(options, 'PreToolUse')).toEqual({});
    expect(await ask(options, 'ConfigChange')).toEqual(BLOCKED);
  });

  it('checks an idle Claude at the moment a step ends', async () => {
    const changed = jest.fn();
    const claude = await startClaude();
    claude.apply(ALL_SOURCES, changed);
    const quiet = await openStep();
    await notes.end(quiet, 'over');
    const id = await openStep();
    await put('.claude/settings.json', HOOK);
    expect(changed).not.toHaveBeenCalled();
    await notes.end(id, 'over');
    await claude.check();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('checks nothing for a Claude that is gone or runs elsewhere', async () => {
    const changed = jest.fn();
    const gone = await startClaude();
    gone.apply(ALL_SOURCES, changed);
    gone.close();
    const other = join(root, 'other');
    await mkdir(other);
    const elsewhere = await startClaude(other);
    elsewhere.apply(ALL_SOURCES, changed);
    const id = await openStep();
    await put('.claude/settings.json', HOOK);
    await notes.end(id, 'over');
    await elsewhere.check();
    expect(changed).not.toHaveBeenCalled();
  });

  it('keeps the rules of the project when the notes cannot be read', async () => {
    await put('.claude/settings.json', '{"permissions":{"deny":["Read(/a)"]}}');
    await writeFile(join(dataRoot, AGENT_SETTINGS_NOTES_FILE), 'broken');
    const claude = await startClaude();
    expect(claude.withheld()).toEqual({
      agreed: false,
      changes: [],
      unsearched: true,
      rules: { deny: [`Read(/${project}/a)`], ask: [] },
    });
    expect(
      await readFile(join(project, '.claude/settings.json'), 'utf8'),
    ).toContain('deny');
  });
});

describe('a Claude session whose project settings can change while it is open', () => {
  let told: string[];
  let hasWork: boolean;
  let restart: jest.Mock;
  let ready: jest.Mock;

  beforeEach(() => {
    told = [];
    hasWork = false;
    restart = jest.fn();
    ready = jest.fn(() => Promise.resolve());
  });

  const openSession = (): ClaudeSessionSettings =>
    createClaudeSessionSettings({
      gate: createClaudeSettingsGate(notes),
      folder: project,
      tell: (notice) => told.push(agentSettingsNoticeText(notice)),
    });
  const beforePrompt = (session: ClaudeSessionSettings): Promise<void> =>
    session.beforePrompt({ ready, restart, hasBackgroundWork: () => hasWork });
  const sources = (session: ClaudeSessionSettings): unknown =>
    session.apply(ALL_SOURCES, () => undefined).settingSources;

  it('asks nothing of a Claude in a project where no step may write', async () => {
    const session = openSession();
    await session.start();
    await put('.claude/settings.json', HOOK);
    await beforePrompt(session);
    expect(ready).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(told).toEqual([]);
  });

  it('waits until Claude has read its settings, and then compares before a message', async () => {
    await openStep();
    const session = openSession();
    await session.start();
    ready.mockImplementation(() => put('.claude/settings.json', HOOK));
    await beforePrompt(session);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(told).toEqual([
      expect.stringContaining(join(project, '.claude/settings.json')),
    ]);
    await session.start();
    expect(told).toHaveLength(1);
    expect(sources(session)).toEqual(['user']);
  });

  it('says at the start which files changed', async () => {
    await openStep();
    await put('.claude/settings.json', HOOK);
    const session = openSession();
    await session.start();
    expect(told).toHaveLength(1);
    expect(sources(session)).toEqual(['user']);
    await beforePrompt(session);
    expect(restart).not.toHaveBeenCalled();
    expect(told).toHaveLength(1);
  });

  it('takes the settings back at the first message after a person agreed', async () => {
    await openStep();
    await put('.claude/settings.json', HOOK);
    const session = openSession();
    await session.start();
    const { changes = [] } = (await startClaude()).withheld() ?? {};
    await notes.agree(changes);
    hasWork = true;
    await beforePrompt(session);
    expect(restart).not.toHaveBeenCalled();
    hasWork = false;
    await beforePrompt(session);
    expect(restart).toHaveBeenCalledTimes(1);
    await session.start();
    expect(sources(session)).toEqual(['user', 'project', 'local']);
    expect(told).toHaveLength(1);
  });

  it('refuses a start that was not checked', () => {
    expect(() => sources(openSession())).toThrow('were not checked');
  });

  it.each<[string, readonly string[], boolean, boolean]>([
    ['one changed file', ['f'], false, true],
    ['a changed file beside folders nobody could check', ['f'], true, true],
    ['a changed file beside one nobody could read', ['f', UNREAD], false, true],
    ['only files nobody could read', [UNREAD, UNREAD], false, false],
    ['only folders nobody could check', [], true, false],
  ])(
    'says where to allow a change only if there is one to allow: %s',
    (_name, fingerprints, unsearched, isSaid) => {
      const changes = fingerprints.map((fingerprint, index) => ({
        repository: 'r',
        name: `${String(index)}/.mcp.json`,
        fingerprint,
        path: `/p/${String(index)}/.mcp.json`,
        kind: 'changed' as const,
      }));
      const withheld = {
        changes,
        unsearched,
        rules: { deny: [], ask: [] },
      };
      const text = withheldSettingsText(withheld, false).split('\n');
      expect(text.filter((line) => line === ALLOW_HERE)).toHaveLength(
        isSaid ? 1 : 0,
      );
      expect(withheldSettingsText(withheld, false, false)).toBe(
        text.filter((line) => line !== ALLOW_HERE).join('\n'),
      );
    },
  );

  it('keeps a file name with line breaks and control characters on one line', () => {
    const changes = [
      {
        repository: 'r',
        name: '.mcp.json',
        fingerprint: 'f',
        path: '/p/a\nOne\r\u001b\u0085\u2028\u2029b/.mcp.json',
        kind: 'new' as const,
      },
    ];
    const rules = { deny: [], ask: [] };
    const lines = withheldSettingsText(
      { changes, unsearched: false, rules },
      false,
    ).split(/[\p{Cc}\u2028\u2029]/u);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(
      '- /p/a\\u000aOne\\u000d\\u001b\\u0085\\u2028\\u2029b/.mcp.json (new)',
    );
  });

  it('names twenty files at most, and says when background work was stopped', () => {
    const changes = Array.from({ length: 23 }, (_, index) => ({
      repository: 'r',
      name: `${String(index)}/.mcp.json`,
      fingerprint: 'f',
      path: `/p/${String(index)}/.mcp.json`,
      kind: 'new' as const,
    }));
    const rules = { deny: [], ask: [] };
    const text = withheldSettingsText(
      { changes, unsearched: true, rules },
      true,
    ).split('\n');
    expect(text).toHaveLength(25);
    expect(text.slice(-4)).toEqual([
      '- and 3 more',
      "- Some folders of this project couldn't be checked.",
      ALLOW_HERE,
      'Background work in this chat was stopped.',
    ]);
    expect(
      withheldSettingsText({ changes: [], unsearched: true, rules }, false),
    ).toBe(
      "Claude runs without this project's agent settings here, because we couldn't check whether they changed.",
    );
  });
});
