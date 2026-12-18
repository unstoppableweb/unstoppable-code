import { BRAND } from '@canopy/brand/current';
import { ASK_USER_HTTP_TIMEOUT_MS } from '../../../lib/canopy-injected-tool-surfaces';

/**
 * The daemon-registered Canopy tool route a plugin-free turn may reach: the
 * server name the daemon registered it under, and the loopback URL and
 * per-route bearer its tool server minted (CAN-9909 8a-6 6-2b). Nothing else
 * is accepted, so a route the daemon did not register never reaches the SDK.
 */
export interface PluginFreeCanopyRoute {
  readonly serverName: string;
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
}

/** The MCP server config the SDK receives, rebuilt from a checked route. */
interface PluginFreeCanopyServer {
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
  /** The CLI's per-call wall clock: AskUserQuestion waits up to an hour (S2b-ii I3). */
  readonly timeout: number;
}

/** SDK options accepted and sanitized by `pluginFreeSession.tools.isolateSdkOptions`. */
export interface PluginFreeSdkOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly extraArgs?: Readonly<Record<string, string | null>>;
  readonly settingSources?: readonly string[];
  readonly strictMcpConfig?: boolean;
  readonly plugins?: readonly unknown[];
  /** A settings path is never kept: only an object's allowlisted keys are. */
  readonly settings?: unknown;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
}

/** The flag-tier settings an isolated invocation gets. */
export type PluginFreeSdkSettings = {
  readonly env: { readonly CLAUDE_CODE_PLUGIN_DIRS: '' };
  readonly autoMemoryEnabled: false;
  readonly ultracode?: boolean;
  readonly permissions?: { readonly deny?: string[]; readonly ask?: string[] };
  readonly useAutoModeDuringPlan?: boolean;
};

/** The fields the isolation rebuilds for every SDK attempt. */
export type PluginFreeIsolatedSdkOptions = {
  readonly env: Record<string, string>;
  readonly extraArgs?: Record<string, string | null>;
  readonly settingSources: [];
  readonly strictMcpConfig: true;
  readonly plugins: [];
  readonly settings: PluginFreeSdkSettings;
  readonly mcpServers: Record<string, PluginFreeCanopyServer>;
};

/** Standalone isolation contract for plugin-free Claude turns in the daemon host. */
export interface PluginFreeSessionIsolation {
  readonly tools: {
    resolveEffectiveChatPluginContext(): Promise<{
      readonly selections: {
        readonly collectionIds: readonly never[];
        readonly pluginRefs: readonly never[];
        readonly skillRefs: readonly never[];
      };
    }>;
    resolvePlugins(): Promise<{
      readonly sdkPlugins: never[];
      readonly mcpServers: Record<string, never>;
      readonly warnings: string[];
    }>;
    loadCachedInventory(): Promise<null>;
    isolateSdkOptions(
      options: PluginFreeSdkOptions,
      canopy: PluginFreeCanopyRoute | undefined,
    ): PluginFreeIsolatedSdkOptions;
  };
  readonly process: {
    admitClaudeSessionMods(): Promise<never>;
  };
}

// The harness overlays isolation on the session's original QueryOptions.
// Reject new keys before that merge can forward them, even if the SDK later
// adds options the plugin-free session has never reviewed.
const ALLOWED_SDK_OPTIONS = new Set<PropertyKey>([
  'abortController',
  'allowDangerouslySkipPermissions',
  'canUseTool',
  'cwd',
  'disallowedTools',
  'effort',
  'env',
  'extraArgs',
  'hooks',
  'managedSettings',
  'maxTurns',
  'mcpServers',
  'model',
  'pathToClaudeCodeExecutable',
  'perTaskStopAffordance',
  'permissionMode',
  'plugins',
  'promptSuggestions',
  'sandbox',
  'settingSources',
  'settings',
  'spawnClaudeCodeProcess',
  'strictMcpConfig',
  'systemPrompt',
  'thinking',
]);

/** Safe OS/process environment keys permitted on an isolated SDK invocation. */
const ALLOWED_SDK_ENV_KEYS = new Set<string>([
  'APPDATA',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'COLORTERM',
  'COMSPEC',
  'DISABLE_TELEMETRY',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALAPPDATA',
  'LOGNAME',
  'NO_COLOR',
  'PATH',
  'PATHEXT',
  'SHELL',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'USERPROFILE',
  'WINDIR',
]);

/** CLI extraArgs permitted on an isolated plugin-free SDK invocation (none). */
const ALLOWED_SDK_EXTRA_ARGS = new Set<string>();

/*
 * The exact shapes the daemon's tool server mints for a route
 * (canopy-tools/tool-server.ts register()): `http://127.0.0.1:<port>`, a
 * random UUID path segment, and a 32-byte base64url bearer. Its listener
 * answers only these, so anything else is not a daemon-registered route.
 */
const CANOPY_ROUTE_URL =
  /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/canopy-tools\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/mcp$/;
const CANOPY_ROUTE_BEARER = /^Bearer [A-Za-z0-9_-]{43}$/;
const CANOPY_ROUTE_KEYS = ['headers', 'serverName', 'type', 'url'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
}

/**
 * Returns the SDK server config for the daemon-registered route under this
 * build's tool namespace, or null. Each field is read once, then the config
 * is rebuilt from the checked values: no extra field, header or getter
 * reaches the SDK.
 */
function registeredCanopyServer(route: unknown): PluginFreeCanopyServer | null {
  if (!isRecord(route) || !hasExactKeys(route, CANOPY_ROUTE_KEYS)) return null;
  const { serverName, type, url, headers } = route;
  if (serverName !== BRAND.tools.namespace || type !== 'http') return null;
  if (typeof url !== 'string') return null;
  const port = CANOPY_ROUTE_URL.exec(url)?.[1];
  if (port === undefined || Number(port) > 65535) return null;
  if (!isRecord(headers) || !hasExactKeys(headers, ['Authorization']))
    return null;
  const authorization = headers.Authorization;
  if (
    typeof authorization !== 'string' ||
    !CANOPY_ROUTE_BEARER.test(authorization)
  )
    return null;
  return {
    type: 'http',
    url,
    headers: { Authorization: authorization },
    timeout: ASK_USER_HTTP_TIMEOUT_MS,
  };
}

function filterAllowedEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const seen = new Set<string>();
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    // Only a kept key is ambiguous (Windows env is case-insensitive); every
    // other key is dropped, whatever its case.
    if (!ALLOWED_SDK_ENV_KEYS.has(upper)) continue;
    if (seen.has(upper))
      throw new Error('Duplicate environment variable key is not allowed.');
    seen.add(upper);
    if (typeof value === 'string') filtered[key] = value;
  }
  return filtered;
}

function filterAllowedExtraArgs(
  extraArgs: Readonly<Record<string, string | null>>,
): Record<string, string | null> {
  const filtered: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(extraArgs)) {
    if (ALLOWED_SDK_EXTRA_ARGS.has(key)) filtered[key] = value;
  }
  return filtered;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string')
    ? [...value]
    : undefined;
}

/**
 * The session's settings, reduced to the keys that can only narrow what the
 * CLI may do (Ultra, native rules, Plan mode); auto-memory is always off.
 */
function isolatedSettings(settings: unknown): PluginFreeSdkSettings {
  const kept = isRecord(settings) ? settings : {};
  const { ultracode, permissions, useAutoModeDuringPlan } = kept;
  const rules = isRecord(permissions) ? permissions : {};
  const deny = stringList(rules.deny);
  const ask = stringList(rules.ask);
  return {
    env: { CLAUDE_CODE_PLUGIN_DIRS: '' },
    autoMemoryEnabled: false,
    ...(typeof ultracode === 'boolean' && { ultracode }),
    ...((deny || ask) && {
      permissions: { ...(deny && { deny }), ...(ask && { ask }) },
    }),
    ...(typeof useAutoModeDuringPlan === 'boolean' && {
      useAutoModeDuringPlan,
    }),
  };
}

/**
 * The daemon session has no resolver, proxy or runtime directory. The
 * session supplies its own registered worktree route separately from
 * resolved servers and applies isolation last on every SDK attempt. Only
 * the route the daemon registered under this build's tool namespace, with
 * its minted loopback URL and bearer, is handed to the SDK (6-2b).
 */
export const pluginFreeSession: PluginFreeSessionIsolation = {
  tools: {
    resolveEffectiveChatPluginContext: () =>
      Promise.resolve({
        selections: { collectionIds: [], pluginRefs: [], skillRefs: [] },
      }),
    resolvePlugins: () =>
      Promise.resolve({ sdkPlugins: [], mcpServers: {}, warnings: [] }),
    loadCachedInventory: () => Promise.resolve(null),
    isolateSdkOptions(options, canopy) {
      const server = registeredCanopyServer(canopy);
      if (!server) throw new Error('The worktree tool route is unavailable.');
      for (const key of Reflect.ownKeys(options)) {
        if (!ALLOWED_SDK_OPTIONS.has(key))
          throw new Error('Unsupported plugin-free SDK option.');
      }
      const { env, extraArgs, settings } = options;
      return {
        // Omitting env would let the SDK inherit the daemon's process.env.
        env: filterAllowedEnv(env ?? {}),
        ...(extraArgs !== undefined
          ? { extraArgs: filterAllowedExtraArgs(extraArgs) }
          : {}),
        settingSources: [],
        strictMcpConfig: true,
        plugins: [],
        settings: isolatedSettings(settings),
        mcpServers: { [BRAND.tools.namespace]: server },
      };
    },
  },
  process: {
    admitClaudeSessionMods: () =>
      Promise.reject(new Error('Mod admission is unavailable on this host.')),
  },
};
