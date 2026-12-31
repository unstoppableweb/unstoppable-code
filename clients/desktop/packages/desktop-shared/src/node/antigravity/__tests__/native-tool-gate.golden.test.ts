import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  ANTIGRAVITY_LINUX_HOOK_TOOL_PATHS,
  antigravityToolGateScript,
  prepareAntigravityProfile,
  resolveAntigravityHookTools,
} from '../runtime';

jest.mock('@canopy/desktop-shared/node/acp', () => ({ connectAcp: jest.fn() }));

let missingFiles = new Set<string>();

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    access: (...args: Parameters<typeof actual.access>): Promise<void> =>
      missingFiles.has(String(args[0]))
        ? Promise.reject(
            Object.assign(new Error('ENOENT: no such file'), {
              code: 'ENOENT',
            }),
          )
        : actual.access(...args),
  };
});

const darwin = process.platform === 'darwin';
const linux = process.platform === 'linux';
const windows = process.platform === 'win32';
const windowsIt = windows ? it : it.skip;
const posixIt = darwin || linux ? it : it.skip;
const gateDescribe = darwin || linux || windows ? describe : describe.skip;
const linuxIt = linux ? it : it.skip;

let profile: string;
let command: string;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function at(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (Array.isArray(current) && typeof key === 'number')
      current = current[key];
    else if (isRecord(current) && typeof key === 'string')
      current = current[key];
    else return undefined;
  }
  return current;
}

gateDescribe('Antigravity native tool gate', () => {
  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'agy-gate-golden-'));
    await prepareAntigravityProfile(profile);
    const hooks: unknown = JSON.parse(
      await readFile(join(profile, 'config/hooks.json'), 'utf8'),
    );
    command = String(
      at(hooks, 'canopy-approval', 'PreToolUse', 0, 'hooks', 0, 'command'),
    );
  });

  afterAll(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  function withLocale(locale?: Record<string, string>): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (locale === undefined) return env;
    for (const key of Object.keys(env))
      if (key === 'LANG' || key.startsWith('LC_')) delete env[key];
    return { ...env, ...locale };
  }

  function run(
    stdin: string | Buffer,
    env: NodeJS.ProcessEnv,
    redirect: string,
    verbatim: boolean,
  ): ReturnType<typeof spawnSync> {
    if (!windows)
      return spawnSync('/bin/sh', ['-c', `${command}${redirect}`], {
        input: stdin,
        env,
      });
    return spawnSync(
      'cmd.exe',
      verbatim ? ['/c', ...command.split(' ')] : ['/c', command],
      { input: stdin, env, windowsHide: true },
    );
  }

  function decide(
    stdin: string | Buffer,
    redirect = '',
    servers: string | null = 'canopy\nselected\nsel-ected',
    locale?: Record<string, string>,
    verbatim = false,
  ): string {
    const env = withLocale(locale);
    delete env[brandEnvName('ANTIGRAVITY_MCP_SERVERS')];
    if (servers !== null)
      env[brandEnvName('ANTIGRAVITY_MCP_SERVERS')] = servers;
    const result = run(stdin, env, redirect, verbatim);
    if (result.status !== 0) return 'failed';
    const lines = result.stdout.toString().trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed: unknown = JSON.parse(lines[0]);
    const decision = at(parsed, 'decision');
    expect(['force_ask', 'deny']).toContain(decision);
    return String(decision);
  }

  const call = (name: unknown, args: Record<string, unknown> = {}): string =>
    JSON.stringify({ conversationId: 'c', toolCall: { args, name } });

  function all(
    decision: 'force_ask' | 'deny',
    inputs: readonly string[],
    servers?: string | null,
    locale?: Record<string, string>,
  ): void {
    for (const input of inputs)
      expect([input, decide(input, '', servers, locale)]).toEqual([
        input,
        decision,
      ]);
  }

  it('reaches the approval prompt only for tools that have one', () => {
    all('force_ask', [
      ...[
        'read_file',
        'run_command',
        'mcp_canopy_GetGitPreferences',
        'mcp_selected_tool',
        'mcp_sel-ected_tool',
      ].map((name) => call(name)),
      call('mcp_selected_tool', { record: { __type: 'note' } }),
    ]);
    const large = { Content: 'x'.repeat(3 * 1024 * 1024) };
    expect(decide(call('mcp_selected_tool', large))).toBe('force_ask');
    expect(decide(call('write_file'))).toBe(windows ? 'deny' : 'force_ask');
    all('deny', [
      ...[
        'invoke_subagent',
        'manage_subagents',
        'search_web',
        'edit_file',
        'mcp_',
        'mcp_canopy_',
        'mcp_rogue_tool',
        'read_file\n',
        'mcp_canopy_\nread_file',
        'mcp_canopy_x\r',
        'mcp_canopy_a\tb',
        7,
        { read_file: 1 },
        ['read_file'],
      ].map((name) => call(name)),
      call('invoke_subagent', { name: 'read_file' }),
      '',
      'not json',
      '{"toolCall":{}}',
    ]);
    for (const servers of [null, ''])
      all('deny', [call('mcp_canopy_GetGitPreferences')], servers);
  });

  posixIt('gets the same answer in every language setting', () => {
    const settings = darwin
      ? [
          ['LC_ALL', 'en_US.UTF-8'],
          ['LC_ALL', 'ja_JP.eucJP'],
          ['LANG', 'ja_JP.eucJP'],
          ['LC_CTYPE', 'ja_JP.eucJP'],
        ]
      : [
          ['LC_ALL', 'C.UTF-8'],
          ['LANG', 'C.UTF-8'],
        ];
    for (const [key = '', value = ''] of settings) {
      const locale = { [key]: value };
      const active = spawnSync('/usr/bin/locale', ['charmap'], {
        env: withLocale(locale),
        encoding: 'utf8',
      });
      expect(active.stdout.trim()).toBe(value.split('.')[1]);
      all(
        'deny',
        ['mcp_canopy_\u4e2d\nx', 'mcp_canopy_x\u4e2d\r'].map((name) =>
          call(name),
        ),
        'canopy',
        locale,
      );
    }
  });

  posixIt('exits non-zero when its decision cannot be written', () => {
    expect(decide(call('read_file'), ' >&-')).toBe('failed');
  });

  windowsIt('matches names exactly, where PowerShell would ignore case', () => {
    for (const name of [
      'Read_File',
      'RUN_COMMAND',
      'MCP_canopy_tool',
      'mcp_CANOPY_tool',
    ])
      expect([name, decide(call(name))]).toEqual([name, 'deny']);
    for (const stdin of [
      '{"toolcall":{"name":"read_file"}}',
      '{"toolCall":{"Name":"read_file"}}',
      '{"ToolCall":{"name":"read_file"}}',
    ])
      expect([stdin, decide(stdin)]).toEqual([stdin, 'deny']);
  });

  windowsIt('denies a payload that is not clean UTF-8 JSON', () => {
    const payload = Buffer.from(call('read_file'));
    for (const stdin of [
      Buffer.concat([payload, Buffer.from([0])]),
      Buffer.concat([Buffer.from([0xff]), payload]),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]),
      Buffer.from(call('read_file\u0000')),
    ])
      expect(decide(stdin)).toBe('deny');
  });

  windowsIt('decides the same however cmd.exe receives the command', () => {
    expect(command).toMatch(/^[A-Za-z0-9 :\\_.+/=-]+$/);
    expect(command.length).toBeLessThan(8000);
    for (const verbatim of [false, true]) {
      expect(
        decide(call('run_command'), '', undefined, undefined, verbatim),
      ).toBe('force_ask');
      expect(
        decide(call('search_web'), '', undefined, undefined, verbatim),
      ).toBe('deny');
    }
  });

  posixIt('never sources a startup file named in the environment', async () => {
    const marker = join(profile, 'startup-sourced');
    const startup = join(profile, 'startup.sh');
    await writeFile(startup, `/usr/bin/touch '${marker}'\n`);
    const env = {
      ...process.env,
      BASH_ENV: startup,
      ENV: startup,
      [brandEnvName('ANTIGRAVITY_MCP_SERVERS')]: 'canopy',
    };
    const run = spawnSync('/bin/sh', ['-c', command], {
      input: call('read_file'),
      env,
    });
    expect(run.stdout.toString().trim()).toBe('{"decision":"force_ask"}');
    expect(existsSync(marker)).toBe(false);
  });

  linuxIt('denies payloads the Linux parser cannot read unambiguously', () => {
    for (const stdin of [
      '{"toolCall":{"name":"invoke_subagent","name":"read_file"}}',
      '{"toolCall":{"name":"read_file"},"toolCall":{"name":"read_file"}}',
      '{"toolCall":{"name":"read\\u005ffile"}}',
      '{"tool\\u0043all":{"name":"read_file"}}',
      '{"toolCall":{"na\\u006de":"read_file"}}',
      '{"toolCall":{"name":"read_file"}} trailing',
      '{"toolCall":{"name":"read_file"}}{}',
      '{"toolCall":{"name":"read_file"},}',
      '{"toolCall":{"name":"read_file",}}',
      '["read_file"]',
      '"read_file"',
      '{"toolCall":["read_file"]}',
      '{"toolCall":{"args":{"x":"bad\\q"},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":"\\u12\\n34"},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":"\\u0\\t00e9"},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":"\\u12\\\\34"},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":"tab\there"},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":01},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":True},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":"unterminated},"name":"read_file"}}',
      '{"toolCall":{"args":{"x":"line\nbreak"},"name":"read_file"}}',
      '{"toolCall":{"name":"read_file"}\u000b}',
      '{"args":{"toolCall":{"name":"read_file"}}}',
    ])
      expect([stdin, decide(stdin)]).toEqual([stdin, 'deny']);
  });

  linuxIt('reads valid payloads in any JSON layout', () => {
    for (const stdin of [
      ' {\r\n "toolCall" :\t{ "name" : "run_command" } }\n',
      JSON.stringify(
        {
          conversationId: 'c',
          toolCall: {
            args: {
              name: 'invoke_subagent',
              nested: [1, -2.5e3, true, null, { s: 'q"\\/\u00e9\n' }],
              toolCall: { name: 'search_web' },
            },
            name: 'write_file',
          },
        },
        null,
        2,
      ),
      '{"toolCall":{"name":"read_file","args":{}},"conversationId":"c"}',
      call('run_command', { CommandLine: 'a\u007fb' }),
      '{"toolCall":{"args":{"x":"\\\\u12\\n\\u00e9\\\\"},"name":"read_file"}}',
    ])
      expect([stdin, decide(stdin)]).toEqual([stdin, 'force_ask']);
    expect(
      decide(call('invoke_subagent', { toolCall: { name: 'read_file' } })),
    ).toBe('deny');
    for (const name of ['run_command\u007f', 'read\u007f_file'])
      expect([name, decide(call(name))]).toEqual([name, 'deny']);
  });

  linuxIt('runs grep and awk without the inherited environment', async () => {
    const run = (env: NodeJS.ProcessEnv, name: string): string => {
      const result = spawnSync('/bin/sh', ['-c', command], {
        input: call(name),
        env: {
          ...env,
          [brandEnvName('ANTIGRAVITY_MCP_SERVERS')]: 'canopy',
        },
      });
      return result.stdout.toString().trim();
    };
    const denied =
      '{"decision":"deny","reason":"This tool is unavailable in this app."}';
    for (const env of [
      { ...process.env, GREP_OPTIONS: '-v' },
      { ...process.env, LC_ALL: 'C.UTF-8', POSIXLY_CORRECT: '1' },
    ])
      expect(run(env, 'invoke_subagent')).toBe(denied);
    const heap = join(profile, 'gawk-heap.pma');
    await writeFile(heap, '');
    await truncate(heap, 64 * 1024 * 1024);
    const persisted = { ...process.env, GAWK_PERSIST_FILE: heap };
    for (const attempt of [1, 2, 3])
      expect([attempt, run(persisted, 'read_file')]).toEqual([
        attempt,
        '{"decision":"force_ask"}',
      ]);
    expect(run(persisted, 'invoke_subagent')).toBe(denied);
  });

  linuxIt('runs bash, grep and awk from the paths it resolved', async () => {
    const tools = await resolveAntigravityHookTools('linux');
    const script = await readFile(join(profile, 'approval-hook.sh'), 'utf8');
    expect(command.startsWith(`${tools.bash} -p '`)).toBe(true);
    expect(script.startsWith(`#!${tools.bash}\n`)).toBe(true);
    expect(script).toContain(`| exec -c ${tools.grep} -a -o -E `);
    expect(script).toContain(`| exec -c ${tools.awk} '`);
  });
});

describe('the programs behind the gate', () => {
  afterEach(() => {
    missingFiles = new Set();
  });

  it('come from fixed system folders, never from the search path', async () => {
    const present = ['/usr/bin/bash', '/bin/grep', '/usr/bin/awk'];
    const tools = await resolveAntigravityHookTools('linux', (file) =>
      Promise.resolve(present.includes(file)),
    );
    expect(tools).toEqual({
      bash: '/usr/bin/bash',
      grep: '/bin/grep',
      awk: '/usr/bin/awk',
    });
    const script = antigravityToolGateScript('linux', tools);
    expect(script.startsWith('#!/usr/bin/bash\n')).toBe(true);
    expect(script).toContain('| exec -c /bin/grep -a -o -E ');
    expect(script).toContain("| exec -c /usr/bin/awk '");

    const none = (): Promise<boolean> => Promise.resolve(false);
    expect(await resolveAntigravityHookTools('darwin', none)).toEqual({
      bash: '/bin/bash',
      grep: '/usr/bin/grep',
      awk: '/usr/bin/awk',
    });
    expect(antigravityToolGateScript('darwin')).toMatch(/^#!\/bin\/bash\n/);
  });

  it.each(['bash', 'grep', 'awk'] as const)(
    'must include %s on Linux, or the chat does not start',
    async (tool) => {
      const paths = ANTIGRAVITY_LINUX_HOOK_TOOL_PATHS[tool];
      await expect(
        resolveAntigravityHookTools('linux', (file) =>
          Promise.resolve(!paths.includes(file)),
        ),
      ).rejects.toThrow(
        `Google chats need ${tool}, which wasn't found at ${paths.join(' or ')}. Install it, then try again.`,
      );
    },
  );

  (process.platform === 'linux' ? it : it.skip)(
    'refuses to prepare a profile when awk is missing',
    async () => {
      missingFiles = new Set(ANTIGRAVITY_LINUX_HOOK_TOOL_PATHS.awk);
      const dir = await mkdtemp(join(tmpdir(), 'agy-gate-tools-'));
      try {
        await expect(prepareAntigravityProfile(dir)).rejects.toThrow(
          /Google chats need awk, which wasn't found at \/usr\/bin\/awk or \/bin\/awk/,
        );
        await expect(readdir(dir)).resolves.toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
