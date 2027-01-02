import {
  claudeConfigFolder,
  claudePlaceEnvironment,
} from '@canopy/core-platform/claude-place';
import { readdirSync, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type {
  Options as QueryOptions,
  Settings,
} from '@anthropic-ai/claude-agent-sdk';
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

export interface PluginFreeCanopyRoute {
  readonly serverName: string;
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
}

interface PluginFreeCanopyServer {
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
  readonly timeout: number;
  readonly alwaysLoad: true;
}

export interface PluginFreeSdkOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly extraArgs?: Readonly<Record<string, string | null>>;
  readonly settingSources?: readonly string[];
  readonly strictMcpConfig?: boolean;
  readonly plugins?: readonly unknown[];
  readonly settings?: unknown;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly persistSession?: unknown;
  readonly resume?: unknown;
  readonly forkSession?: unknown;
  readonly resumeSessionAt?: unknown;
}

export type PluginFreeSdkSettings = {
  readonly env: { readonly CLAUDE_CODE_PLUGIN_DIRS: '' };
  readonly autoMemoryEnabled: false;
  readonly enabledPlugins?: Readonly<Record<string, false>>;
  readonly ultracode?: boolean;
  readonly permissions?: { readonly deny?: string[]; readonly ask?: string[] };
  readonly useAutoModeDuringPlan?: boolean;
};

export type PluginFreeIsolatedSdkOptions = {
  readonly env: Record<string, string>;
  readonly extraArgs?: Record<string, string | null>;
  readonly settingSources: [];
  readonly strictMcpConfig: true;
  readonly plugins: [];
  readonly settings: PluginFreeSdkSettings;
  readonly mcpServers: Record<string, PluginFreeCanopyServer>;
};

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

const ALLOWED_SDK_OPTIONS = new Set<PropertyKey>([
  'abortController',
  'allowDangerouslySkipPermissions',
  'canUseTool',
  'cwd',
  'disallowedTools',
  'effort',
  'env',
  'extraArgs',
  'forkSession',
  'hooks',
  'managedSettings',
  'maxTurns',
  'mcpServers',
  'model',
  'pathToClaudeCodeExecutable',
  'perTaskStopAffordance',
  'permissionMode',
  'persistSession',
  'plugins',
  'promptSuggestions',
  'resume',
  'resumeSessionAt',
  'sandbox',
  'settingSources',
  'settings',
  'spawnClaudeCodeProcess',
  'strictMcpConfig',
  'systemPrompt',
  'thinking',
]);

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

const RTK_SDK_ENV_KEYS = new Set<string>([
  'RTK_DB_PATH',
  'RTK_TEE_DIR',
  'RTK_TELEMETRY_DISABLED',
]);

const ALLOWED_SDK_EXTRA_ARGS = new Set<string>();

const CANOPY_ROUTE_URL =
  /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/canopy-tools\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/mcp$/;
const CANOPY_ROUTE_BEARER = /^Bearer [A-Za-z0-9_-]{43}$/;
const CANOPY_SERVER_NAMES: ReadonlySet<string> = new Set([
  BRAND.tools.namespace,
  `${BRAND.tools.namespace}_app_advisor`,
  `${BRAND.tools.namespace}_pipeline_editor`,
]);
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

function registeredCanopyServer(route: unknown): PluginFreeCanopyServer | null {
  if (!isRecord(route) || !hasExactKeys(route, CANOPY_ROUTE_KEYS)) return null;
  const { serverName, type, url, headers } = route;
  if (!CANOPY_SERVER_NAMES.has(String(serverName)) || type !== 'http')
    return null;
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
    alwaysLoad: true,
  };
}

function filterAllowedEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const seen = new Set<string>();
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (RTK_SDK_ENV_KEYS.has(key)) {
      if (typeof value === 'string') filtered[key] = value;
      continue;
    }
    const upper = key.toUpperCase();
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

export interface PluginFreeSessionInstructions {
  readonly systemPromptAppend: string | null;
  readonly globalInstructionsBlock: string | null;
  readonly globalInstructionsSnapshot: string | null;
}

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

const CLAUDE_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function claudeConfigDirs(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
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
    if (entries.some((entry) => !entry.isDirectory() && !entry.isFile()))
      throw new ClaudeModUncheckablePluginError(
        `Claude can't start: ${folder} holds a link this app can't check. Remove it.`,
      );
    for (const mod of listClaudeSessionMods(configDir, resume))
      for (const id of mod.inlineIds) ids.add(id);
  }
  return Array.from(ids).sort();
}

export function inClaudeFolder(
  options: QueryOptions,
  folder: string,
): QueryOptions {
  const { settings, resume, env } = options;
  const kept: Settings = typeof settings === 'object' ? settings : {};
  const off = sessionModIds([claudeConfigFolder(folder)], resume);
  return {
    ...options,
    env: { ...env, ...claudePlaceEnvironment(folder) },
    ...(off.length > 0 && {
      settings: {
        ...kept,
        enabledPlugins: {
          ...kept.enabledPlugins,
          ...Object.fromEntries(off.map((id): [string, false] => [id, false])),
        },
      },
    }),
  };
}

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
      const { env, extraArgs, settings, resume, forkSession, resumeSessionAt } =
        options;
      if (
        resumeSessionAt !== undefined &&
        (resume === undefined || forkSession !== true)
      )
        throw new Error('Unsupported plugin-free SDK option.');
      if (
        ('persistSession' in options && options.persistSession !== false) ||
        (resume !== undefined &&
          (typeof resume !== 'string' || !CLAUDE_SESSION_ID.test(resume))) ||
        (forkSession !== undefined && typeof forkSession !== 'boolean') ||
        (resumeSessionAt !== undefined &&
          (typeof resumeSessionAt !== 'string' ||
            !CLAUDE_SESSION_ID.test(resumeSessionAt)))
      )
        throw new Error('Unsupported plugin-free SDK option value.');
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
        mcpServers: {
          [canopy?.serverName ?? BRAND.tools.namespace]: server,
        },
      };
    },
  },
  process: {
    admitClaudeSessionMods: () =>
      Promise.reject(new Error('Mod admission is unavailable on this host.')),
  },
};
