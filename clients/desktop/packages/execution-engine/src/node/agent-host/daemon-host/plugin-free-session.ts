import { readdirSync, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { Settings } from '@anthropic-ai/claude-agent-sdk';
import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { ASK_USER_HTTP_TIMEOUT_MS } from '../../../lib/canopy-injected-tool-surfaces';
import { appendUserOverallPreferencesBlock } from '../../../lib/global-instructions';
import {
  ClaudeModUncheckablePluginError,
  claudeChildHome,
  effectiveClaudeConfigDir,
  listClaudeSessionModIds,
  listClaudeSessionMods,
} from '../../plugins/claude-mod-admission';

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
  /** A stored session id (a UUID) to resume or fork. */
  readonly resume?: unknown;
  readonly forkSession?: unknown;
}

/** The flag-tier settings an isolated invocation gets. */
export type PluginFreeSdkSettings = {
  readonly env: { readonly CLAUDE_CODE_PLUGIN_DIRS: '' };
  readonly autoMemoryEnabled: false;
  /**
   * Every `<name>@inline` Mod Claude wrote in a session, off: a resumed
   * session reloads them, consent or not, unless flag-tier settings turn
   * them off (as main does while Mods are off).
   */
  readonly enabledPlugins?: Readonly<Record<string, false>>;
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
  // A resume or whole-history fork of the chat's stored session (CAN-9909).
  // A point-in-time fork (`resumeSessionAt`) stays refused.
  'forkSession',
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
  'resume',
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
  'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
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

/** The launch's instructions a plugin-free Claude session composes. */
export interface PluginFreeSessionInstructions {
  readonly systemPromptAppend: string | null;
  readonly globalInstructionsBlock: string | null;
  readonly globalInstructionsSnapshot: string | null;
}

/**
 * The system prompt append of a plugin-free Claude session, as main's
 * session manager composes it: a resumed or forked session keeps the global
 * instructions it was created with (its snapshot), a new one gets the
 * current block.
 */
export function pluginFreeSystemPromptAppend(
  instructions: PluginFreeSessionInstructions,
  resumed: boolean,
): string | undefined {
  return appendUserOverallPreferencesBlock(
    instructions.systemPromptAppend ?? undefined,
    (resumed
      ? instructions.globalInstructionsSnapshot
      : instructions.globalInstructionsBlock) ?? '',
  );
}

/** A Claude session id: the only `resume` value a plugin-free turn takes. */
const CLAUDE_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The config folders the CLI may read: it gets no `CLAUDE_CONFIG_DIR`, so
 * `.claude` under the home folder its environment names (as main resolves
 * the child's home), else the user's own, plus the profile folder (an extra
 * folder only adds disables).
 */
function claudeConfigDirs(env: Readonly<Record<string, string>>): string[] {
  const home = claudeChildHome(env, hostOperatingSystem() === 'win32');
  const profile = env.USERPROFILE?.trim() ? env.USERPROFILE : undefined;
  return Array.from(
    new Set(
      [home, ...(profile === undefined ? [] : [profile])].map((each) =>
        effectiveClaudeConfigDir(undefined, process.cwd(), each),
      ),
    ),
  );
}

/**
 * The `@inline` ids of every Mod Claude wrote in a session. The resumed
 * session's own folder must read, or the attempt fails: a Mod there would
 * load at its start.
 */
function sessionModIds(
  configDirs: readonly string[],
  resume: string | undefined,
): string[] {
  const ids = new Set<string>();
  for (const configDir of configDirs) {
    for (const id of listClaudeSessionModIds(configDir)) ids.add(id);
    if (resume === undefined) continue;
    const folder = path.join(configDir, 'dev-mods', resume);
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT')
        throw new Error("The resumed session's Mods can't be checked.");
      continue;
    }
    // The Mod listing skips a link (or other special entry), which the CLI
    // may still follow.
    if (entries.some((entry) => !entry.isDirectory() && !entry.isFile()))
      throw new ClaudeModUncheckablePluginError(
        `Claude can't start: ${folder} holds a link this app can't check. Remove it.`,
      );
    for (const mod of listClaudeSessionMods(configDir, resume))
      for (const id of mod.inlineIds) ids.add(id);
  }
  return Array.from(ids).sort();
}

/**
 * The session's settings, reduced to the keys that can only narrow what the
 * CLI may do (Ultra, native rules, Plan mode); auto-memory is always off,
 * and so is every Mod Claude wrote in a session.
 */
function isolatedSettings(
  settings: unknown,
  modIds: readonly string[],
): PluginFreeSdkSettings {
  const kept = isRecord(settings) ? settings : {};
  const { ultracode, permissions, useAutoModeDuringPlan } = kept;
  const rules = isRecord(permissions) ? permissions : {};
  const deny = stringList(rules.deny);
  const ask = stringList(rules.ask);
  return {
    env: { CLAUDE_CODE_PLUGIN_DIRS: '' },
    autoMemoryEnabled: false,
    ...(modIds.length > 0 && {
      enabledPlugins: Object.fromEntries(
        modIds.map((id): [string, false] => [id, false]),
      ),
    }),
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
 * The settings of a Claude launch on the background service's own login
 * (`daemon` custody, CAN-10760), for chat turns and helper calls alike. It
 * keeps every other restriction, turns workflows and bundled skills off (a
 * review skill can fork without a tool call), and never invites workflow
 * orchestration.
 */
export function serviceLoginSettings(
  settings: Settings | string | undefined,
): Settings {
  const restricted: Settings = {
    ...(typeof settings === 'object' && settings),
    disableBundledSkills: true,
    disableWorkflows: true,
  };
  delete restricted.ultracode;
  return restricted;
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
      const { env, extraArgs, settings, resume, forkSession } = options;
      if (
        (resume !== undefined &&
          (typeof resume !== 'string' || !CLAUDE_SESSION_ID.test(resume))) ||
        (forkSession !== undefined && typeof forkSession !== 'boolean')
      )
        throw new Error('Unsupported plugin-free SDK option value.');
      // Omitting env would let the SDK inherit the daemon's process.env.
      const isolatedEnv = filterAllowedEnv(env ?? {});
      return {
        env: isolatedEnv,
        ...(extraArgs !== undefined
          ? { extraArgs: filterAllowedExtraArgs(extraArgs) }
          : {}),
        settingSources: [],
        strictMcpConfig: true,
        plugins: [],
        settings: isolatedSettings(
          settings,
          sessionModIds(
            claudeConfigDirs(isolatedEnv),
            typeof resume === 'string' ? resume : undefined,
          ),
        ),
        mcpServers: { [BRAND.tools.namespace]: server },
      };
    },
  },
  process: {
    admitClaudeSessionMods: () =>
      Promise.reject(new Error('Mod admission is unavailable on this host.')),
  },
};
