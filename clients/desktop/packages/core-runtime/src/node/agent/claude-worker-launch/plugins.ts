import { cleanTrustedNodeEnvironment } from '../../trusted-node-environment';
import { isClaudeWorkerAbsolutePath } from './env';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchMcpServerEntry,
  type ClaudeLaunchPlatform,
  type ClaudeWorkerPluginPort,
  type ClaudeWorkerPluginResolution,
} from './types';

export const CLAUDE_WORKER_PLUGINS_NOT_ADMITTED = 'plugins-not-admitted';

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
        } catch {}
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
  readonly reservedServerNames: readonly string[];
  readonly withheldEnvNames: readonly string[];
  readonly platform: ClaudeLaunchPlatform;
}

const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'];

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

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const MAX_FIELD_LENGTH = 32_768;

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
