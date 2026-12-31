import { posix, win32 } from 'node:path';
import { pickShellVariables } from '../host-requests/turn-shell-variables';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchBrand,
  type ClaudeLaunchPlatform,
} from './types';

export const CLAUDE_WORKER_LIBUV_REQUIRED_KEYS = [
  'HOMEDRIVE',
  'HOMEPATH',
  'LOGONSERVER',
  'PATH',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
] as const;

export const CLAUDE_WORKER_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';

const LOCALE_KEYS = [
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
] as const;

const LOCALE = /^[A-Za-z0-9_.@-]{1,64}$/;
const TERM = /^[A-Za-z0-9._+-]{1,64}$/;
const WINDOWS_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
export const CLAUDE_WORKER_MODEL_ID =
  /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,159}$/;
export const CLAUDE_WORKER_SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_LINE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:[^\0\r\n]*$/;
const MAX_VALUE_LENGTH = 32_768;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const PROVIDER_ROUTING_KEYS: Readonly<
  Record<string, (value: string) => boolean>
> = {
  ANTHROPIC_BASE_URL: (value) => httpUrl(value),
  ANTHROPIC_AUTH_TOKEN: (value) => singleLine(value),
  ANTHROPIC_API_KEY: (value) => singleLine(value),
  ANTHROPIC_CUSTOM_HEADERS: (value) =>
    value
      .split('\n')
      .every((line) => line.length === 0 || HEADER_LINE.test(line)),
  ANTHROPIC_DEFAULT_HAIKU_MODEL: (value) => CLAUDE_WORKER_MODEL_ID.test(value),
  ANTHROPIC_DEFAULT_SONNET_MODEL: (value) => CLAUDE_WORKER_MODEL_ID.test(value),
  ANTHROPIC_DEFAULT_OPUS_MODEL: (value) => CLAUDE_WORKER_MODEL_ID.test(value),
  ANTHROPIC_SMALL_FAST_MODEL: (value) => CLAUDE_WORKER_MODEL_ID.test(value),
  CLAUDE_CODE_SUBAGENT_MODEL: (value) => CLAUDE_WORKER_MODEL_ID.test(value),
  CLAUDE_CODE_SUBAGENT_MODEL_FORCE: (value) => value === '1',
  CLAUDE_CODE_INLINE_TOOLS: (value) => value === 'false',
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: (value) => value === '1',
  DISABLE_PROMPT_CACHING: (value) => value === '1',
};

export const CLAUDE_WORKER_ROUTED_MODEL_ENV: readonly string[] = [
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

export const CLAUDE_WORKER_PROVIDER_ROUTING_ENV: readonly string[] =
  Object.keys(PROVIDER_ROUTING_KEYS);

const UNCARRIED_ENV_EXACT: ReadonlySet<string> = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_USE_SYSTEM_CA',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);
const UNCARRIED_ENV_PREFIXES: readonly string[] = [
  'ANTHROPIC_',
  'AWS_',
  'BEDROCK_',
  'CLAUDE_CODE_USE_',
  'CLAUDE_CODE_SKIP_',
  'CLOUD_ML_',
  'VERTEX_REGION_',
];

export function isClaudeWorkerAccountEnvKey(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    UNCARRIED_ENV_EXACT.has(upper) ||
    UNCARRIED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export const CLAUDE_WORKER_NETWORK_ENV: readonly string[] = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

export interface ClaudeWorkerEnvInput {
  readonly platform: ClaudeLaunchPlatform;
  readonly brand: ClaudeLaunchBrand;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly integrationBaseUrl: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly sdkSessionId: string;
  readonly sessionKey: string;
  readonly nodeExecutablePath: string;
  readonly rtkBinaryPath: string;
  readonly rtkManagedEnv: Readonly<Record<string, string>>;
  readonly rtkEnabled: boolean;
  readonly gitBashPath?: string;
  readonly caffeinateBinDir?: string;
  readonly claudeConfigDir?: string;
  readonly networkEnv?: Readonly<Record<string, string | undefined>>;
  readonly providerEnv?: Readonly<Record<string, string>>;
  readonly githubToken?: string;
}

function refuse(what: string): never {
  throw new ClaudeWorkerLaunchRefusedError(
    'invalid_option_value',
    `The Claude worker launch has an invalid ${what}.`,
  );
}

function controlFree(value: string): boolean {
  return (
    value.length <= MAX_VALUE_LENGTH &&
    !value.includes('\0') &&
    !value.includes('\r')
  );
}

function singleLine(value: string): boolean {
  return controlFree(value) && !value.includes('\n');
}

function httpUrl(value: string): boolean {
  if (!singleLine(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isClaudeWorkerAbsolutePath(
  platform: ClaudeLaunchPlatform,
  value: string,
): boolean {
  if (!singleLine(value) || value.length === 0) return false;
  if (platform !== 'win32') return posix.isAbsolute(value);
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(value);
}

function searchPath(
  platform: ClaudeLaunchPlatform,
  value: string | undefined,
): string[] {
  if (value === undefined || !singleLine(value)) return [];
  const entries =
    platform === 'win32'
      ? value
          .split(';')
          .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
          .filter((entry) => !entry.includes('%'))
      : value.split(':');
  return [
    ...new Set(
      entries.filter((entry) => isClaudeWorkerAbsolutePath(platform, entry)),
    ),
  ];
}

function safeUserName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    singleLine(value) &&
    !value.includes('=')
  );
}

function hostReader(
  platform: ClaudeLaunchPlatform,
  hostEnv: Readonly<Record<string, string | undefined>>,
): (name: string) => string | undefined {
  if (platform !== 'win32')
    return (name) =>
      Object.prototype.hasOwnProperty.call(hostEnv, name) &&
      typeof hostEnv[name] === 'string'
        ? hostEnv[name]
        : undefined;
  return (name) => {
    let found: string | undefined;
    for (const [key, value] of Object.entries(hostEnv)) {
      if (key.toUpperCase() !== name.toUpperCase() || typeof value !== 'string')
        continue;
      if (found !== undefined && found !== value) refuse(`host ${name}`);
      found = value;
    }
    return found;
  };
}

function posixBasics(
  env: Record<string, string>,
  input: ClaudeWorkerEnvInput,
  host: (name: string) => string | undefined,
): void {
  const absolute = (name: string): void => {
    const value = host(name);
    if (value !== undefined && isClaudeWorkerAbsolutePath('linux', value))
      env[name] = value;
  };
  absolute('HOME');
  absolute('TMPDIR');
  if (input.platform === 'linux')
    for (const name of [
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
    ])
      absolute(name);
  for (const name of ['USER', 'LOGNAME']) {
    const value = host(name);
    if (value !== undefined && safeUserName(value)) env[name] = value;
  }
  const tz = host('TZ');
  if (tz !== undefined && tz.length > 0 && tz.length <= 256 && singleLine(tz))
    env.TZ = tz;
  for (const name of LOCALE_KEYS) {
    const value = host(name);
    if (value !== undefined && LOCALE.test(value)) env[name] = value;
  }
  if (
    input.platform === 'darwin' &&
    LOCALE_KEYS.every((name) => env[name] === undefined)
  )
    env.LANG = 'en_US.UTF-8';
  const entries = searchPath('linux', host('PATH'));
  if (input.caffeinateBinDir !== undefined)
    entries.unshift(input.caffeinateBinDir);
  if (entries.length > 0) env.PATH = [...new Set(entries)].join(':');
}

function windowsBasics(
  env: Record<string, string>,
  input: ClaudeWorkerEnvInput,
  host: (name: string) => string | undefined,
): void {
  const systemRoot = host('SystemRoot');
  if (
    systemRoot === undefined ||
    !/^[A-Za-z]:[\\/]/.test(systemRoot) ||
    !isClaudeWorkerAbsolutePath('win32', systemRoot) ||
    systemRoot.includes('%')
  )
    refuse('host SystemRoot');
  env.SystemRoot = systemRoot;
  env.WINDIR = systemRoot;
  env.SystemDrive = systemRoot.slice(0, 2);
  env.ComSpec = win32.join(systemRoot, 'System32', 'cmd.exe');
  env.PATHEXT = CLAUDE_WORKER_WINDOWS_PATHEXT;
  const absolute = (name: string): string | undefined => {
    const value = host(name);
    if (value !== undefined && isClaudeWorkerAbsolutePath('win32', value)) {
      env[name] = value;
      return value;
    }
    return undefined;
  };
  const profile = absolute('USERPROFILE');
  const drive =
    profile !== undefined ? /^([A-Za-z]:)(\\.*)$/.exec(profile) : null;
  if (drive) {
    env.HOMEDRIVE = drive[1] ?? '';
    env.HOMEPATH = drive[2] ?? '';
  }
  for (const name of ['APPDATA', 'LOCALAPPDATA', 'ProgramData', 'TEMP', 'TMP'])
    absolute(name);
  const user = host('USERNAME');
  if (user !== undefined && safeUserName(user)) env.USERNAME = user;
  for (const name of ['NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']) {
    const value = host(name);
    if (value !== undefined && WINDOWS_TOKEN.test(value)) env[name] = value;
  }
  env.LOGONSERVER = '';
  env.USERDOMAIN = '';
  const lang = host('LANG');
  if (lang !== undefined && LOCALE.test(lang)) env.LANG = lang;
  const path = searchPath('win32', host('PATH'));
  if (path.length > 0) env.PATH = path.join(';');
  if (input.gitBashPath !== undefined) {
    if (
      !isClaudeWorkerAbsolutePath('win32', input.gitBashPath) ||
      win32.basename(input.gitBashPath).toLowerCase() !== 'bash.exe'
    )
      refuse('Git Bash path');
    env.CLAUDE_CODE_GIT_BASH_PATH = input.gitBashPath;
  }
}

function daemonKeys(
  env: Record<string, string>,
  input: ClaudeWorkerEnvInput,
): void {
  const { brand, platform } = input;
  for (const [name, value] of [
    ['project id', input.projectId],
    ['worktree id', input.worktreeId],
    ['chat id', input.chatId],
    ['session key', input.sessionKey],
  ] as const)
    if (value.length === 0 || !singleLine(value)) refuse(name);
  if (
    typeof input.sdkSessionId !== 'string' ||
    !CLAUDE_WORKER_SESSION_UUID.test(input.sdkSessionId)
  )
    refuse('Claude session id');
  let origin: URL;
  try {
    origin = new URL(input.integrationBaseUrl);
  } catch {
    refuse('route origin');
  }
  if (origin.protocol !== 'http:' || !LOOPBACK_HOSTS.has(origin.hostname))
    refuse('route origin');
  for (const [name, value] of [
    ['trusted Node path', input.nodeExecutablePath],
    ['RTK binary path', input.rtkBinaryPath],
  ] as const)
    if (!isClaudeWorkerAbsolutePath(platform, value)) refuse(name);

  env[brand.envName('CLAUDE_TERMINAL_MODE')] = '1';
  env[brand.envName('PROJECT_ID')] = input.projectId;
  env[brand.envName('WORKTREE_ID')] = input.worktreeId;
  env[brand.envName('CHAT_ID')] = input.chatId;
  env[brand.envName('CLAUDE_SESSION_ID')] = input.sdkSessionId;
  env[brand.envName('DESKTOP_INTEGRATION_BASE_URL')] = origin.origin;
  env[brand.envName('DESKTOP_INTEGRATION_SESSION_KEY')] = input.sessionKey;
  env[brand.envName('ELECTRON_NODE_PATH')] = input.nodeExecutablePath;
  env[brand.envName('RTK_BINARY_PATH')] = input.rtkBinaryPath;
  env[brand.envName('PREF_RTK_ENABLED')] = input.rtkEnabled ? 'true' : 'false';
  env.RTK_TELEMETRY_DISABLED = '1';
  for (const name of ['RTK_DB_PATH', 'RTK_TEE_DIR']) {
    if (!Object.prototype.hasOwnProperty.call(input.rtkManagedEnv, name))
      continue;
    const value = input.rtkManagedEnv[name];
    if (value === undefined || !isClaudeWorkerAbsolutePath(platform, value))
      refuse(name);
    env[name] = value;
  }
  env.CLAUDE_CODE_PLUGIN_DIRS = '';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.DISABLE_AUTOUPDATER = '1';
  if (input.claudeConfigDir !== undefined) {
    if (!isClaudeWorkerAbsolutePath(platform, input.claudeConfigDir))
      refuse('Claude config folder');
    env.CLAUDE_CONFIG_DIR = input.claudeConfigDir;
  }
}

function providerRouting(
  env: Record<string, string>,
  input: ClaudeWorkerEnvInput,
): void {
  const byName = new Map<string, string>();
  for (const [name, value] of Object.entries(input.providerEnv ?? {})) {
    const canonical = input.platform === 'win32' ? name.toUpperCase() : name;
    const check = Object.prototype.hasOwnProperty.call(
      PROVIDER_ROUTING_KEYS,
      canonical,
    )
      ? PROVIDER_ROUTING_KEYS[canonical]
      : undefined;
    if (check === undefined) continue;
    if (typeof value !== 'string' || !controlFree(value) || !check(value))
      refuse(canonical);
    const seen = byName.get(canonical);
    if (seen !== undefined && seen !== value) refuse(canonical);
    byName.set(canonical, value);
  }
  for (const [name, value] of byName) env[name] = value;
  if (input.githubToken !== undefined) {
    if (input.githubToken.length === 0 || !singleLine(input.githubToken))
      refuse('GitHub token');
    env.GH_TOKEN = input.githubToken;
  }
}

function networkSettings(
  env: Record<string, string>,
  input: ClaudeWorkerEnvInput,
): void {
  if (input.networkEnv === undefined) return;
  const { picked, unusable } = pickShellVariables(
    input.networkEnv,
    CLAUDE_WORKER_NETWORK_ENV,
    input.platform === 'win32',
  );
  const [refused] = unusable;
  if (refused !== undefined) refuse(refused);
  const bypasses = ['NO_PROXY', 'no_proxy'].filter((name) => name in picked);
  for (const name of bypasses.length > 0 ? bypasses : ['NO_PROXY'])
    picked[name] = [
      ...new Set([
        ...(picked[name] ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
        '127.0.0.1',
        'localhost',
        '::1',
        '[::1]',
      ]),
    ].join(',');
  Object.assign(env, picked);
}

export function buildClaudeWorkerEnv(
  input: ClaudeWorkerEnvInput,
): Record<string, string> {
  const env: Record<string, string> = {};
  const host = hostReader(input.platform, input.hostEnv);
  if (input.platform === 'win32') windowsBasics(env, input, host);
  else posixBasics(env, input, host);
  const term = host('TERM');
  env.TERM = term !== undefined && TERM.test(term) ? term : 'xterm-256color';
  const colorTerm = host('COLORTERM');
  env.COLORTERM =
    colorTerm === 'truecolor' || colorTerm === '24bit'
      ? colorTerm
      : 'truecolor';
  daemonKeys(env, input);
  providerRouting(env, input);
  networkSettings(env, input);
  if (input.platform === 'win32') {
    const present = new Set(Object.keys(env).map((key) => key.toUpperCase()));
    for (const key of CLAUDE_WORKER_LIBUV_REQUIRED_KEYS)
      if (!present.has(key)) env[key] = '';
  }
  return env;
}
