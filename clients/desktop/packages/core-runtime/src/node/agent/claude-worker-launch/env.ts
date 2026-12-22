import { posix, win32 } from 'node:path';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchBrand,
  type ClaudeLaunchPlatform,
} from './types';

/*
 * A daemon Claude worker's env (CAN-9909 B3a-v2): an ALLOWLIST built from an
 * empty object. Nothing is inherited from the daemon's process.env; every key
 * is named below, copied from the host's typed env snapshot, injected by the
 * daemon, or one of the provider-routing keys a caller may set. Every other
 * name, whatever its case or source (CLAUDE_CODE_SAFE_MODE, SHELL_PREFIX,
 * SIMPLE, NODE_OPTIONS, LD_*, DYLD_*, ELECTRON_*, BUN_*, SSL_*, BASH_*,
 * proxies, ANTHROPIC_MODEL, CLAUDE_CONFIG_DIR, ...), is dropped, so a new
 * Claude switch cannot reach a worker without a reviewed change here.
 *
 * The host spawns the worker with exactly this env (B4: TerminalEngine with
 * `environmentOverride: launch.config.env`, never merged over
 * `host.environment.base()` or `getEnhancedEnv()`).
 */

/**
 * libuv v1.51 `required_vars` (a copy of core-platform's internal
 * LIBUV_REQUIRED_KEYS in supervision/shared.ts): a Windows child whose env
 * block lacks one gets the daemon's own value, so a missing one is set empty.
 */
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

/** Windows executable extensions: no `.JS`/`.VBS`/`.PS1` on a bare name. */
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
/** A model id: `opus[1m]`, a Bedrock ARN, an Ollama tag; never a flag. */
export const CLAUDE_WORKER_MODEL_ID =
  /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,159}$/;
export const CLAUDE_WORKER_SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_LINE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:[^\0\r\n]*$/;
const NO_PROXY_ENTRY = /^[A-Za-z0-9.*:[\]_-]{1,253}$/;
const MAX_VALUE_LENGTH = 32_768;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Provider-routing keys a caller (`claudeEnvOverride`) may set, and the value
 * each takes. Every real worker route on develop (AI Credits, org gateway,
 * Ollama, the account proxy, the E2E mock) uses only these. Any other caller
 * key is dropped; a listed key with an invalid value refuses the launch.
 */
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
  // The Canopy gateway needs tool payloads not inlined (CAN-4647).
  CLAUDE_CODE_INLINE_TOOLS: (value) => value === 'false',
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: (value) => value === '1',
  DISABLE_PROMPT_CACHING: (value) => value === '1',
};

/**
 * The routing keys that name a model Claude may run (side and subagent
 * aliases): each is checked by the model policy like the main model.
 */
export const CLAUDE_WORKER_ROUTED_MODEL_ENV: readonly string[] = [
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

/** The caller-settable env names, for hosts and tests. */
export const CLAUDE_WORKER_PROVIDER_ROUTING_ENV: readonly string[] =
  Object.keys(PROVIDER_ROUTING_KEYS);

/**
 * Claude-relevant env names the worker env does NOT inherit from the host:
 * the account, credentials, provider backend or endpoint (Anthropic API,
 * OAuth, Bedrock, Vertex, AWS, Google, profile folder) and the network path
 * (proxies, custom CAs). `buildClaudeWorkerEnv` drops every one of them from
 * `hostEnv`; only the caller-routed subset (`CLAUDE_WORKER_PROVIDER_ROUTING_ENV`,
 * from `providerEnv`) and an explicit `networkProxy` reach a worker. Hosts
 * that choose between this launch and one that WOULD read them (the desktop's
 * retained worker) check this one list, beside the allowlist, so the two
 * cannot drift. Matching is case-blind (Windows env names).
 */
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

/** A daemon-supplied network proxy; ambient proxy env is never inherited. */
export interface ClaudeWorkerNetworkProxy {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  /** Hosts that bypass the proxy; loopback is always added. */
  readonly noProxy?: readonly string[];
}

export interface ClaudeWorkerEnvInput {
  readonly platform: ClaudeLaunchPlatform;
  readonly brand: ClaudeLaunchBrand;
  /**
   * The host's env snapshot Tier 1 keys (PATH, HOME, TMPDIR, locale, TERM,
   * Windows basics) are read from. Only named keys are read; on Windows by
   * name case-insensitively.
   */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** The B1 route's origin. */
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
  /** Darwin's no-op caffeinate folder, put first on PATH. */
  readonly caffeinateBinDir?: string;
  /** A daemon-chosen Claude config folder (never the host's or a caller's). */
  readonly claudeConfigDir?: string;
  readonly networkProxy?: ClaudeWorkerNetworkProxy;
  /** Caller provider routing: only {@link CLAUDE_WORKER_PROVIDER_ROUTING_ENV}. */
  readonly providerEnv?: Readonly<Record<string, string>>;
  /** A host-brokered GitHub token (a pipeline step's), never from env. */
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

/** An absolute path on [platform]: a drive or UNC path on Windows. */
export function isClaudeWorkerAbsolutePath(
  platform: ClaudeLaunchPlatform,
  value: string,
): boolean {
  if (!singleLine(value) || value.length === 0) return false;
  if (platform !== 'win32') return posix.isAbsolute(value);
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(value);
}

/**
 * The host's search path, absolute entries only: a relative or empty entry
 * (the working folder) would let a bare name resolve to a repository file.
 * Windows entries lose their quotes and any `%VAR%` entry is dropped.
 */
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

/**
 * Reads named keys of the host snapshot. Windows names are case-insensitive:
 * two spellings of one name with different values refuse the launch, since
 * the child would see either.
 */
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
  // Terminal.app parity: a macOS GUI session sets no locale.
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
  // Pinned: never the host's or a caller's, so a hook's .cmd stub runs on
  // the system cmd.exe and a bare name never resolves to a script host.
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
  // Empty, so libuv never copies the daemon's own.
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

/** The daemon's own keys: session correlation, the B1 origin, RTK, plugins. */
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
  // The rewrite hook runs this binary before the approval hook decides.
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
  // An inherited plugin folder list loads nothing (the settings env pins it
  // too).
  env.CLAUDE_CODE_PLUGIN_DIRS = '';
  // An unattended worker never phones home or updates itself, like a
  // delegation child (CLAUDE_NONESSENTIAL_TRAFFIC_OPT_OUT_ENV): pinned on every
  // build, so a local-only or self-host daemon needs no extra port.
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.DISABLE_AUTOUPDATER = '1';
  if (input.claudeConfigDir !== undefined) {
    if (!isClaudeWorkerAbsolutePath(platform, input.claudeConfigDir))
      refuse('Claude config folder');
    env.CLAUDE_CONFIG_DIR = input.claudeConfigDir;
  }
}

/** The caller's provider routing, by listed name only. */
function providerRouting(
  env: Record<string, string>,
  input: ClaudeWorkerEnvInput,
): void {
  const byName = new Map<string, string>();
  for (const [name, value] of Object.entries(input.providerEnv ?? {})) {
    // POSIX names are case-sensitive: `anthropic_base_url` is another
    // variable Claude never reads, and is dropped like any unlisted one.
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

function networkProxy(
  env: Record<string, string>,
  proxy: ClaudeWorkerNetworkProxy | undefined,
): void {
  if (proxy === undefined) return;
  for (const [name, value] of [
    ['HTTP_PROXY', proxy.httpProxy],
    ['HTTPS_PROXY', proxy.httpsProxy],
  ] as const) {
    if (value === undefined) continue;
    if (!httpUrl(value)) refuse(name);
    env[name] = value;
  }
  const bypass = new Set<string>();
  for (const entry of proxy.noProxy ?? []) {
    if (!NO_PROXY_ENTRY.test(entry)) refuse('NO_PROXY');
    bypass.add(entry);
  }
  // The B1 route is loopback: a proxy must never see its bearer.
  bypass.add('127.0.0.1');
  bypass.add('localhost');
  bypass.add('::1');
  bypass.add('[::1]');
  env.NO_PROXY = [...bypass].join(',');
}

/**
 * Builds a daemon Claude worker's complete env from `{}` (Tiers 1-4 of the
 * B3a-v2 design: host basics, daemon keys, caller provider routing, a daemon
 * proxy). Throws ClaudeWorkerLaunchRefusedError('invalid_option_value') for a
 * malformed daemon value, a listed caller key with an invalid value, or an
 * ambiguous Windows spelling; unlisted keys are dropped.
 */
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
  networkProxy(env, input.networkProxy);
  if (input.platform === 'win32') {
    const present = new Set(Object.keys(env).map((key) => key.toUpperCase()));
    for (const key of CLAUDE_WORKER_LIBUV_REQUIRED_KEYS)
      if (!present.has(key)) env[key] = '';
  }
  return env;
}
