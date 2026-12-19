import { cleanTrustedNodeEnvironment } from '../../trusted-node-environment';
import { isClaudeWorkerAbsolutePath } from './env';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchMcpServerEntry,
  type ClaudeLaunchPlatform,
  type ClaudeWorkerPluginPort,
  type ClaudeWorkerPluginResolution,
} from './types';

/*
 * Plugins for daemon Claude workers (CAN-9909 B3a). Resolving them belongs to
 * the plugins lane (B3b); B3a only fixes the seam. The default port refuses,
 * so a worker launches with no plugins and no plugin MCP entries, and every
 * answer reaches the launch through mergeWorkerPluginLaunch, the one place it
 * touches the settings JSON and the 0600 MCP config.
 */

/** The refusal reason of the default plugin port. */
export const CLAUDE_WORKER_PLUGINS_NOT_ADMITTED = 'plugins-not-admitted';

/**
 * The default plugin port: refuses every launch, logs the first refusal
 * through [log] and never throws. It reads no plugin folder, marketplace cache
 * or catalog. A host makes one per process.
 */
export function createRefusingClaudeWorkerPluginPort(
  log: (message: string) => void,
): ClaudeWorkerPluginPort {
  let logged = false;
  return {
    resolveWorkerPlugins: () => {
      if (!logged) {
        logged = true;
        try {
          log(
            'Claude worker plugins are not admitted yet; workers launch without plugins.',
          );
        } catch {
          // A failing log sink never fails a launch.
        }
      }
      return Promise.resolve({
        ok: false,
        reason: CLAUDE_WORKER_PLUGINS_NOT_ADMITTED,
      });
    },
  };
}

export interface WorkerPluginLaunchBase {
  readonly settings: Record<string, unknown>;
  readonly mcpServers: Record<string, unknown>;
}

export interface WorkerPluginLaunchMerge {
  readonly settings: Record<string, unknown>;
  readonly mcpServers: Record<string, unknown>;
}

export interface WorkerPluginMergeOptions {
  /** MCP entry names no plugin may take (the launch's own bearer entry). */
  readonly reservedServerNames: readonly string[];
  /**
   * Env names a plugin MCP server never receives: every branded spelling of
   * the hook token's and of the launch's own keys.
   */
  readonly withheldEnvNames: readonly string[];
  /** The launch's platform: a Windows stdio command must be absolute. */
  readonly platform: ClaudeLaunchPlatform;
}

/** Keys that would reach an object's prototype instead of naming a server. */
const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'];

/*
 * The worker env allowlist's boundary, applied to a plugin server's env: a
 * plugin never sets a name that steers Claude, a loader, TLS or a proxy, nor
 * one the worker allowlist itself governs (the OS basics, Windows' pinned
 * shell names, RTK, GitHub). Its server-specific keys (an API key, a level)
 * pass; they reach that MCP server's process only, never the worker's env.
 */
const PLUGIN_ENV_DENIED_PREFIXES = [
  'CLAUDE_',
  'ANTHROPIC_',
  'DISABLE_',
  'NODE_',
  'NPM_CONFIG_',
  'LD_',
  'DYLD_',
  'ELECTRON_',
  'BUN_',
  'SSL_',
  'BASH_',
  'RTK_',
  'LC_',
  'XDG_',
  // Interpreter and runtime startup hooks: each loads code before the
  // server's own (RUBYOPT -r, PERL5OPT -M, PYTHONSTARTUP, JAVA_TOOL_OPTIONS
  // -javaagent, DOTNET_STARTUP_HOOKS, a CLR profiler).
  'RUBY',
  'GEM_',
  'BUNDLE_',
  'PERL',
  'PYTHON',
  'JAVA_',
  '_JAVA_',
  'JDK_',
  'DOTNET_',
  'CORECLR_',
  'COR_',
  'COMPLUS_',
  'GIT_',
  'MALLOC_',
];
const PLUGIN_ENV_DENIED_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'SHELL',
  'ENV',
  'LANG',
  'TERM',
  'COLORTERM',
  'TZ',
  'USER',
  'LOGNAME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'GH_TOKEN',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'TEMP',
  'TMP',
  'USERNAME',
  'LOGONSERVER',
  'USERDOMAIN',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'GCONV_PATH',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'CDPATH',
  'BROWSER',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'NODEJS_OPTIONS',
  'NODEFAULTCURRENTDIRECTORYINEXEPATH',
]);

/** A portable env name; anything else (an `=`, a space) is never passed. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const MAX_FIELD_LENGTH = 32_768;

/** A plugin stdio server's env, inside the worker allowlist's boundary. */
function scrubPluginEnv(
  env: Readonly<Record<string, string>>,
  withheld: ReadonlySet<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(
    cleanTrustedNodeEnvironment(env),
  )) {
    const upper = name.toUpperCase();
    if (
      typeof value !== 'string' ||
      !ENV_NAME.test(name) ||
      value.includes('\0') ||
      withheld.has(upper) ||
      PROTOTYPE_KEYS.includes(name) ||
      PLUGIN_ENV_DENIED_NAMES.has(upper) ||
      PLUGIN_ENV_DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix))
    )
      continue;
    result[name] = value;
  }
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function plainText(value: unknown, singleLine: boolean): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_FIELD_LENGTH &&
    !value.includes('\0') &&
    !(singleLine && /[\r\n]/.test(value))
  );
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') return undefined;
    result[name] = entry;
  }
  return result;
}

/**
 * A worker MCP server entry (a plugin's or a caller's), rebuilt from its
 * checked fields only: a remote `http`/`sse` entry with an http(s) URL and
 * plain headers, or a stdio entry with a command, string args and an env
 * scrubbed to the allowlist's boundary. Anything else answers undefined.
 *
 * On Windows a stdio command must be an absolute path: Claude starts the
 * server in the checkout, and a bare name (`node`) would resolve to a
 * checkout-local `node.exe` before PATH, before any tool approval. On POSIX
 * a relative path with a `/` is refused for the same reason.
 */
export function workerMcpServerEntry(
  entry: unknown,
  withheldEnvNames: readonly string[],
  platform: ClaudeLaunchPlatform,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(entry)) return undefined;
  const { type, url, headers, command, args, env } = entry;
  if (type === 'http' || type === 'sse') {
    if (!plainText(url, true) || !URL.canParse(url)) return undefined;
    const protocol = new URL(url).protocol;
    if (protocol !== 'http:' && protocol !== 'https:') return undefined;
    const result: Record<string, unknown> = { type, url };
    if (headers !== undefined) {
      const checked = stringRecord(headers);
      if (
        checked === undefined ||
        Object.entries(checked).some(
          ([name, value]) => !HEADER_NAME.test(name) || !plainText(value, true),
        )
      )
        return undefined;
      result.headers = checked;
    }
    return result;
  }
  if (type !== undefined && type !== 'stdio') return undefined;
  if (!plainText(command, true) || command.length === 0) return undefined;
  if (platform === 'win32' && !isClaudeWorkerAbsolutePath('win32', command))
    return undefined;
  // On POSIX a relative path (`./bin/server`) would run from the checkout
  // once the entry's own cwd is dropped; only a bare name (searched on the
  // checked PATH) or an absolute path is kept.
  if (
    platform !== 'win32' &&
    command.includes('/') &&
    !isClaudeWorkerAbsolutePath(platform, command)
  )
    return undefined;
  const result: Record<string, unknown> = { command };
  if (type === 'stdio') result.type = 'stdio';
  if (args !== undefined) {
    if (!Array.isArray(args)) return undefined;
    const checkedArgs: string[] = [];
    for (const arg of args as unknown[]) {
      if (!plainText(arg, false)) return undefined;
      checkedArgs.push(arg);
    }
    result.args = checkedArgs;
  }
  if (env !== undefined) {
    const checkedEnv = stringRecord(env);
    if (checkedEnv === undefined) return undefined;
    result.env = scrubPluginEnv(
      checkedEnv,
      new Set(withheldEnvNames.map((name) => name.toUpperCase())),
    );
  }
  return result;
}

/**
 * A plugin port answer as data: only `ok: true` with an array of folders and
 * a plain object of entries admits; a refusal keeps its reason; any other
 * shape is a refusal (`plugin-port-invalid`), so a malformed answer launches
 * the worker with no plugins.
 */
export function normalizeWorkerPluginResolution(
  answer: unknown,
): ClaudeWorkerPluginResolution {
  if (isPlainRecord(answer)) {
    if (
      answer.ok === true &&
      Array.isArray(answer.pluginDirs) &&
      answer.pluginDirs.every((dir) => typeof dir === 'string') &&
      isPlainRecord(answer.mcpServers)
    )
      return {
        ok: true,
        pluginDirs: [...answer.pluginDirs],
        mcpServers: { ...answer.mcpServers } as Record<
          string,
          ClaudeLaunchMcpServerEntry
        >,
      };
    if (answer.ok === false && plainText(answer.reason, true))
      return { ok: false, reason: answer.reason };
  }
  return { ok: false, reason: 'plugin-port-invalid' };
}

/**
 * The one merge of a plugin port answer into a launch (B3b-2 changes this call
 * site only). Unset answers leave [base] as it is: a host that resolved its own
 * plugins already put them in. Any answer pins `CLAUDE_CODE_PLUGIN_DIRS` empty
 * in the flag-tier settings env, so an inherited value loads nothing; an
 * admitted answer adds its MCP entries. A refusal answer adds nothing. Refused
 * (the launch fails): an entry that names a reserved, taken or prototype key,
 * and any plugin folder, since Claude would load a folder's own MCP servers
 * and hooks around this merge until the port can hand over projected folders
 * (B3b-2). A stdio entry's env is scrubbed to the allowlist's boundary.
 */
export function mergeWorkerPluginLaunch(
  base: WorkerPluginLaunchBase,
  resolution: ClaudeWorkerPluginResolution | undefined,
  options: WorkerPluginMergeOptions,
): WorkerPluginLaunchMerge {
  if (resolution === undefined) return base;
  const existingEnv = base.settings.env;
  const settings = {
    ...base.settings,
    env: {
      ...(existingEnv && typeof existingEnv === 'object' ? existingEnv : {}),
      CLAUDE_CODE_PLUGIN_DIRS: '',
    },
  };
  if (resolution.ok !== true) return { settings, mcpServers: base.mcpServers };
  if (resolution.pluginDirs.length > 0)
    throw new ClaudeWorkerLaunchRefusedError(
      'plugin_dirs_unsupported',
      'Plugin folders are not supported for this worker.',
    );

  const taken = new Set(
    [
      ...options.reservedServerNames,
      ...PROTOTYPE_KEYS,
      ...Object.keys(base.mcpServers),
    ].map((name) => name.toLowerCase()),
  );
  const mcpServers = { ...base.mcpServers };
  for (const [name, entry] of Object.entries(resolution.mcpServers)) {
    if (taken.has(name.toLowerCase()))
      throw new ClaudeWorkerLaunchRefusedError(
        'plugin_mcp_reserved',
        'A plugin MCP server uses a reserved name.',
      );
    taken.add(name.toLowerCase());
    const checked = workerMcpServerEntry(
      entry,
      options.withheldEnvNames,
      options.platform,
    );
    if (checked === undefined)
      throw new ClaudeWorkerLaunchRefusedError(
        'invalid_option_value',
        'A plugin MCP server entry is malformed.',
      );
    mcpServers[name] = checked;
  }
  return { settings, mcpServers };
}
