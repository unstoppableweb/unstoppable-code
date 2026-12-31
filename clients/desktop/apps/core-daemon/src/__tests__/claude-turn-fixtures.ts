import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  realClaudeQuery,
  type RealClaudeQuery,
} from '@canopy/execution-engine/node/claude/__tests__/real-claude-query';
import { claudeProjectServersDigest } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { ClaudeProjectServerAdmission } from '@canopy/protocol/claude-mods/admission';
import { seedFilesystemRecords } from './filesystem-fixtures';

export const OWN_PLUGIN = 'tidy@market';

export const COMMAND_HOOKS = {
  hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] },
};

export interface ClaudePluginInstall {
  readonly files?: Readonly<Record<string, unknown>>;
  readonly entry?: Readonly<Record<string, unknown>>;
  readonly records?: readonly Readonly<Record<string, unknown>>[];
  readonly inPlace?: boolean;
}

async function putAll(
  folder: string,
  files: Readonly<Record<string, unknown>>,
): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(
      file,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
}

export async function installClaudePlugin(
  home: string,
  {
    files = {},
    entry = {},
    records,
    inPlace = false,
  }: ClaudePluginInstall = {},
): Promise<{ readonly folder: string; readonly marketplace: string }> {
  const plugins = join(home, '.claude', 'plugins');
  const folder = join(plugins, 'cache', 'tidy');
  const marketplace = join(plugins, 'marketplaces', 'market');
  await putAll(folder, {
    '.claude-plugin/plugin.json': { name: 'tidy' },
    ...files,
  });
  await putAll(marketplace, {
    '.claude-plugin/marketplace.json': {
      name: 'market',
      plugins: [{ name: 'tidy', source: './tidy', ...entry }],
    },
    'tidy/.claude-plugin/plugin.json': { name: 'tidy' },
  });
  const source = inPlace
    ? { source: 'directory', path: marketplace }
    : { source: 'github', repo: 'a/b' };
  await putAll(join(home, '.claude'), {
    'settings.json': {
      enabledPlugins: { [OWN_PLUGIN]: true },
      extraKnownMarketplaces: { market: { source } },
    },
    'plugins/installed_plugins.json': {
      version: 2,
      plugins: {
        [OWN_PLUGIN]: records ?? [{ scope: 'user', installPath: folder }],
      },
    },
    'plugins/known_marketplaces.json': {
      market: {
        source,
        installLocation: marketplace,
      },
    },
  });
  return { folder, marketplace };
}

export async function yesToProjectServers(
  home: string,
  cwd: string,
): Promise<ClaudeProjectServerAdmission> {
  const plugins = join(home, '.claude', 'plugins');
  const manifest = JSON.parse(
    await readFile(
      join(
        plugins,
        'marketplaces',
        'market',
        '.claude-plugin',
        'marketplace.json',
      ),
      'utf8',
    ),
  ) as { readonly plugins: readonly unknown[] };
  const folder = await realpath(cwd);
  const contentDigest = claudeProjectServersDigest({
    pluginId: OWN_PLUGIN,
    installPath: join(plugins, 'cache', 'tidy'),
    entry: manifest.plugins[0],
    folder,
  });
  if (!contentDigest) throw new Error('Expected a digest');
  return {
    pluginId: OWN_PLUGIN,
    folder,
    contentDigest,
    admittedAt: '2026-12-28T00:00:00.000Z',
  };
}

export interface ClaudeCliRecord {
  readonly env: Readonly<Record<string, string>>;
  readonly argv: readonly string[];
  readonly input: string;
}

export const CLAUDE_KEY_CANARY = 'sk-ant-api03-daemon-env-canary';

const PROVIDER_ENV: Readonly<Record<string, string>> = {
  ANTHROPIC_API_KEY: CLAUDE_KEY_CANARY,
  ANTHROPIC_AUTH_TOKEN: CLAUDE_KEY_CANARY,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:9/${CLAUDE_KEY_CANARY}`,
  ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${CLAUDE_KEY_CANARY}`,
  CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_KEY_CANARY,
  CLAUDE_CODE_USE_BEDROCK: '1',
  AWS_BEARER_TOKEN_BEDROCK: CLAUDE_KEY_CANARY,
};

export const PROXY_SIGN_IN_CANARY = 'proxy-sign-in-canary';

export const PROXY_WITH_SIGN_IN = `http://person:${PROXY_SIGN_IN_CANARY}@proxy.test:8080`;

export const PROXIES_WITH_SIGN_IN: Readonly<Record<string, string>> = {
  HTTP_PROXY: PROXY_WITH_SIGN_IN,
  http_proxy: PROXY_WITH_SIGN_IN,
  HTTPS_PROXY: PROXY_WITH_SIGN_IN,
  https_proxy: PROXY_WITH_SIGN_IN,
  ALL_PROXY: PROXY_WITH_SIGN_IN,
  all_proxy: PROXY_WITH_SIGN_IN,
};

export const PROXIES_WITHOUT_SIGN_IN: Readonly<Record<string, string>> =
  Object.fromEntries(
    Object.keys(PROXIES_WITH_SIGN_IN).map((name) => [
      name,
      'http://proxy.test:8080',
    ]),
  );

export const OWN_KEY_CANARY = 'own-settings-key-canary';

export const OWN_KEYS_BLANK = {
  env: {
    SOME_SERVICE_KEY: '',
    AWS_SECRET_ACCESS_KEY: '',
    GLOBAL_KEY: '',
  },
  proxyAuthHelper: '',
};

export async function ownClaudeSettingsWithProxySignIn(
  home: string,
): Promise<() => Promise<void>> {
  const files: readonly (readonly [string, string])[] = [
    [
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        env: {
          HTTPS_PROXY: PROXY_WITH_SIGN_IN,
          http_proxy: PROXY_WITH_SIGN_IN,
          SOME_SERVICE_KEY: OWN_KEY_CANARY,
          AWS_SECRET_ACCESS_KEY: OWN_KEY_CANARY,
          DISABLE_TELEMETRY: '1',
        },
        proxyAuthHelper: 'made-up-helper',
      }),
    ],
    [
      join(home, '.claude.json'),
      JSON.stringify({
        env: { all_proxy: PROXY_WITH_SIGN_IN, GLOBAL_KEY: OWN_KEY_CANARY },
      }),
    ],
  ];
  await mkdir(join(home, '.claude'), { recursive: true });
  for (const [file, text] of files) await writeFile(file, text);
  return async () => {
    for (const [file, text] of files)
      expect(await readFile(file, 'utf8')).toBe(text);
  };
}

export const turnSettingsOf = ({
  argv,
}: Pick<ClaudeCliRecord, 'argv'>): Record<string, unknown> =>
  JSON.parse(flagOf(argv, '--settings') ?? '{}') as Record<string, unknown>;

export const proxiesInTurnSettings = ({
  argv,
}: Pick<ClaudeCliRecord, 'argv'>): Record<string, unknown> => {
  const { env = {} } = JSON.parse(flagOf(argv, '--settings') ?? '{}') as {
    readonly env?: Readonly<Record<string, unknown>>;
  };
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name in PROXIES_WITH_SIGN_IN),
  );
};

const CLI = `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const base = require('node:path').join(__dirname, 'cli-' + process.pid);
writeFileSync(base + '.json', JSON.stringify({ env: process.env, argv: process.argv.slice(2) }));
const out = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const session_id = '00000000-0000-4000-8000-00000000c1a0';
let id = 0;
const uuid = () => '00000000-0000-4000-9000-' + String(++id).padStart(12, '0');
let started = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  appendFileSync(base + '.input', line + '\\n');
  const message = JSON.parse(line);
  if (message.type === 'control_request')
    return out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [], hook_on_failure_supported: true, claude_code_version: '2.1.354', mcp_servers_applied: true } } });
  if (message.type !== 'user') return;
  if (!started) {
    started = true;
    out({ type: 'system', subtype: 'init', session_id, uuid: uuid(), model: 'claude-sonnet-4-5', tools: [], mcp_servers: [], cwd: process.cwd(), permissionMode: 'default', apiKeySource: 'none', slash_commands: [] });
  }
  out({ type: 'assistant', session_id, uuid: uuid(), parent_tool_use_id: null, message: { id: 'msg-' + id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id, uuid: uuid(), result: 'Hello', num_turns: 1, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
});
`;

export async function withProviderEnv(
  dir: string,
  turn: (query: RealClaudeQuery) => Promise<void>,
  more: Readonly<Record<string, string>> = {},
): Promise<ClaudeCliRecord[]> {
  const given = { ...PROVIDER_ENV, ...more };
  const cliDir = join(dir, 'stand-in-cli');
  await mkdir(cliDir, { recursive: true });
  const cli = join(cliDir, 'claude');
  await writeFile(cli, CLI);
  await chmod(cli, 0o755);
  const query = realClaudeQuery();
  const environments = [
    process.env,
    process.getBuiltinModule('node:process').env,
  ];
  const before = environments.map((env) =>
    Object.keys(given).map((name) => [name, env[name]] as const),
  );
  for (const env of environments) Object.assign(env, given);
  try {
    await turn(({ prompt, options }) =>
      query({
        prompt,
        options: { ...options, pathToClaudeCodeExecutable: cli },
      }),
    );
  } finally {
    environments.forEach((env, index) => {
      for (const [name, value] of before[index] ?? [])
        if (value === undefined) delete env[name];
        else env[name] = value;
    });
  }
  const files = await readdir(cliDir);
  return Promise.all(
    files
      .filter((name) => name.endsWith('.json'))
      .map(async (name) => {
        const path = join(cliDir, name);
        const { env, argv } = JSON.parse(await readFile(path, 'utf8')) as Pick<
          ClaudeCliRecord,
          'env' | 'argv'
        >;
        const input = await readFile(
          path.replace(/\.json$/, '.input'),
          'utf8',
        ).catch(() => '');
        return { env, argv, input };
      }),
  );
}

export function flagOf(
  argv: readonly string[],
  flag: string,
): string | undefined {
  const at = argv.findIndex(
    (each) => each === flag || each.startsWith(`${flag}=`),
  );
  return argv[at] === flag ? argv[at + 1] : argv[at]?.slice(flag.length + 1);
}

export function expectLeaseOffTheCommandLine(
  records: readonly ClaudeCliRecord[],
  lease: Readonly<
    Record<'ANTHROPIC_BASE_URL' | 'ANTHROPIC_AUTH_TOKEN', string>
  >,
): void {
  expect(records).toHaveLength(1);
  for (const { env, argv } of records) {
    expect(env).toMatchObject({
      ...lease,
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
    });
    const given = argv.join('\n');
    const { ANTHROPIC_BASE_URL: address, ANTHROPIC_AUTH_TOKEN: token } = lease;
    expect(given).not.toContain(address);
    expect(given).not.toContain(address.split('/').at(-1));
    expect(given).not.toContain(token);
    for (const flag of ['--settings', '--managed-settings'])
      expect(JSON.parse(flagOf(argv, flag) ?? 'null')).toMatchObject({
        permissions: { ask: ['*'] },
      });
  }
}

export function expectNoProviderEnv(records: readonly ClaudeCliRecord[]): void {
  expect(records).toHaveLength(1);
  for (const { env, argv, input } of records) {
    expect(input).toContain('"type":"user"');
    expect(env.PATH).toBeTruthy();
    expect(env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE).toBe('1');
    expect(Object.keys(env).filter((name) => name in PROVIDER_ENV)).toEqual([]);
    expect(JSON.stringify([env, argv, input])).not.toContain(CLAUDE_KEY_CANARY);
  }
}

export async function isolateDaemonModules(
  load: () => Promise<void>,
): Promise<void> {
  const schemas = await import('@canopy/protocol/canopy-core');
  const core = await import('@canopy/protocol/canopy-core/core');
  jest.doMock('@canopy/protocol/canopy-core', () => schemas);
  jest.doMock('@canopy/protocol/canopy-core/core', () => core);
  try {
    await jest.isolateModulesAsync(load);
  } finally {
    jest.dontMock('@canopy/protocol/canopy-core');
    jest.dontMock('@canopy/protocol/canopy-core/core');
  }
}

let dataRoot: string;

export function installTurnRouteHooks(): void {
  beforeAll(async () => {
    if (process.platform !== 'win32') return;
    await promisify(execFile)(
      process.execPath,
      [
        join(
          __dirname,
          '../../../../scripts/test-support/prepare-user-default-owner.mjs',
        ),
        String(process.pid),
      ],
      { windowsHide: true, timeout: 60_000 },
    );
  }, 60_000);

  beforeEach(async () => {
    dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'can4304-bc-')));
    await seedFilesystemRecords(dataRoot);
  });
  afterEach(async () => {
    await rm(dataRoot, { recursive: true, force: true });
  });
}
