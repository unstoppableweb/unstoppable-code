import { BRAND } from '@canopy/brand/current';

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
}

/** SDK options accepted and sanitized by `pluginFreeSession.tools.isolateSdkOptions`. */
export interface PluginFreeSdkOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly extraArgs?: Readonly<Record<string, string | null>>;
  readonly settingSources?: readonly string[];
  readonly strictMcpConfig?: boolean;
  readonly plugins?: readonly unknown[];
  readonly settings?: Record<string, unknown>;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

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
    ): PluginFreeSdkOptions;
  };
  readonly process: {
    admitClaudeSessionMods(): Promise<never>;
  };
}

/** Safe OS/process environment keys permitted on an isolated SDK invocation. */
const ALLOWED_SDK_ENV_KEYS = new Set<string>([
  'APPDATA',
  'COLORTERM',
  'COMSPEC',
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
  return { type: 'http', url, headers: { Authorization: authorization } };
}

function filterAllowedEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const seen = new Set<string>();
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (seen.has(upper))
      throw new Error('Duplicate environment variable key is not allowed.');
    seen.add(upper);
    if (ALLOWED_SDK_ENV_KEYS.has(upper) && typeof value === 'string')
      filtered[key] = value;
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
      const { env, extraArgs, ...rest } = options;
      return {
        ...rest,
        ...(env !== undefined ? { env: filterAllowedEnv(env) } : {}),
        ...(extraArgs !== undefined
          ? { extraArgs: filterAllowedExtraArgs(extraArgs) }
          : {}),
        settingSources: [],
        strictMcpConfig: true,
        plugins: [],
        settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: '' } },
        mcpServers: { [BRAND.tools.namespace]: server },
      };
    },
  },
  process: {
    admitClaudeSessionMods: () =>
      Promise.reject(new Error('Mod admission is unavailable on this host.')),
  },
};
