import { posix, win32 } from 'node:path';
import {
  buildClaudeHookCallbackScript,
  buildPosixNodeStub,
  buildRtkHookWrapperScript,
  buildWindowsNodeStub,
  type ClaudeHookTokenSource,
} from './hooks';
import { mergeWorkerPluginLaunch } from './plugins';
import type {
  ClaudeHookTokenTransport,
  ClaudeLaunchRuntimeBinaries,
  ClaudeLaunchStagingBinaries,
  ClaudeLaunchBrand,
  ClaudeLaunchEndpoint,
  ClaudeLaunchFileRole,
  ClaudeLaunchPermission,
  ClaudeLaunchPlatform,
  ClaudeLaunchSettingSource,
  ClaudeLaunchThinking,
  ClaudeWorkerPluginResolution,
  StagedClaudeLaunchFile,
} from './types';

/*
 * The one staging of a Claude terminal or worker launch (CAN-9909 B3a):
 * settings JSON with every Canopy hook, the MCP config, the hook and RTK
 * scripts with their launcher stubs and the Darwin caffeinate shim. Pure:
 * every host value is an input, nothing is read or written, and the files
 * come back staged for the host's own writer (Electron main for an
 * interactive terminal, core-daemon's claude_worker_runtime writer for a
 * worker). An interactive terminal's CLI args and env are assembled here
 * unchanged ({@link assembleInteractiveClaudeTerminalLaunch}); a daemon
 * worker's come from the typed schema (argv.ts) and the env allowlist
 * (env.ts) instead.
 */

export const CLAUDE_APPROVAL_HOOK_TIMEOUT_SECONDS = 600;

// Matches no command. Any non-empty policy tier keeps Claude's built-in plugin
// guard ahead of a user-installed Mod's tool.check, so a Mod cannot approve a
// call Canopy denied. The same rule as desktop-shared's
// claude-managed-settings.ts (SDK launches), which stays there so the daemon's
// Claude harness closure does not grow; the B3a golden pins them equal.
export const CLAUDE_NEVER_MATCHING_DENY_RULE =
  'Bash(canopy-never-matches-7f3a)';

/** A fresh managed-settings guard for one Claude launch. */
export function claudeManagedSettingsGuard(): {
  permissions: { deny: string[] };
} {
  return { permissions: { deny: [CLAUDE_NEVER_MATCHING_DENY_RULE] } };
}

const MCP_CONFLICT_SUFFIX = 'resolved';
const CAFFEINATE_SHIM = '#!/bin/sh\nexit 0\n';

export interface ClaudeLaunchStagingInput {
  readonly platform: ClaudeLaunchPlatform;
  readonly brand: ClaudeLaunchBrand;
  /** What the staged files name; the command's binaries come after the write. */
  readonly binaries: ClaudeLaunchStagingBinaries;
  readonly endpoint: ClaudeLaunchEndpoint;
  readonly tokenTransport: ClaudeHookTokenTransport;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly cwd: string;
  /** The folder the host writes the staged files into. */
  readonly runtimeDir: string;
  readonly sessionKey: string;
  /** The bearer token of the MCP and hook endpoints. */
  readonly authToken: string;
  /**
   * The token stays out of every staged file and the returned env (CAN-9905):
   * the MCP entry reads it from the token env var, which the host that starts
   * the CLI adds to its environment. `authToken` is then unused.
   */
  readonly authTokenByReference?: true;
  readonly sdkSessionId: string;
  /** `full-access` drops the native `ask: ['*']` fallback. */
  readonly approvalMode?: string;
  /** Only `ultracode` reaches the settings; the effort is a CLI flag. */
  readonly thinking: ClaudeLaunchThinking;
  readonly preventClaudeNativeCaffeinate?: boolean;
  /** The launch's own MCP entry name; the brand's tools namespace by default. */
  readonly canopyMcpServerName: string;
  /** Extra MCP servers, already resolved; a clash with the launch's entry is renamed. */
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  /** Install the approval callback only when the caller owns a session. */
  readonly approvalHookEnabled?: boolean;
  /** Turns harness-native auto-memory off (the local memory preference). */
  readonly suppressNativeAutoMemory: boolean;
  /**
   * A daemon worker's plugin port answer, merged by
   * {@link mergeWorkerPluginLaunch}; unset for a host that resolved its
   * plugins into `mcpServers` and `extendSettings` itself.
   */
  readonly plugins?: ClaudeWorkerPluginResolution;
  /** A last pass over the settings JSON (Electron main's Mod admission merge). */
  readonly extendSettings?: (
    settings: Record<string, unknown>,
  ) => Record<string, unknown>;
  /** `runtime.json`'s `createdAt`. */
  readonly now: () => number;
  /** Reports a renamed MCP entry. */
  readonly warn: (message: string) => void;
}

/** An interactive terminal's launch: the token in the terminal env. */
export interface InteractiveClaudeTerminalLaunchInput extends Omit<
  ClaudeLaunchStagingInput,
  'tokenTransport' | 'plugins'
> {
  readonly tokenTransport: 'env';
  readonly resumeExistingSession: boolean;
  readonly planMode?: boolean;
  readonly permission?: ClaudeLaunchPermission;
  readonly settingSources: readonly ClaudeLaunchSettingSource[];
  readonly maxTurns?: number;
  /** The model the CLI runs, after the host's policy pin; unset omits `--model`. */
  readonly model?: string;
  readonly systemPromptAppend?: string;
  readonly initialPrompt?: string;
  readonly rtkEnabled?: boolean;
  readonly claudeEnvOverride?: Readonly<Record<string, string>>;
}

export interface ClaudeLaunchStaging {
  readonly pathPrepend: string[];
  readonly settingsPath: string;
  readonly mcpConfigPath: string;
  /** In write order, relative to `runtimeDir` with `/`. */
  readonly files: readonly StagedClaudeLaunchFile[];
}

export interface ClaudeLaunchCommand {
  readonly executable: string;
  readonly env: Record<string, string>;
}

export interface ClaudeLaunchAssembly extends ClaudeLaunchStaging {
  readonly args: string[];
  /**
   * The executable and env, resolved after the host wrote the files: a
   * development host may find the Claude binary only once its PATH refresh
   * lands, as Electron main always did.
   */
  command(binaries: ClaudeLaunchRuntimeBinaries): ClaudeLaunchCommand;
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quoteCommandPath(
  platform: ClaudeLaunchPlatform,
  filePath: string,
): string {
  return platform === 'win32' ? `"${filePath}"` : quotePosixShellArg(filePath);
}

/** Joins a staged file's `/` path onto the runtime folder, the host's way. */
export function claudeLaunchRuntimePath(
  input: {
    readonly platform: ClaudeLaunchPlatform;
    readonly runtimeDir: string;
  },
  file: string,
): string {
  return input.platform === 'win32'
    ? win32.join(input.runtimeDir, ...file.split('/'))
    : posix.join(input.runtimeDir, file);
}

function stageHookScriptPair(
  files: StagedClaudeLaunchFile[],
  input: ClaudeLaunchStagingInput,
  pair: {
    baseName: string;
    jsSource: string;
    roles: readonly [ClaudeLaunchFileRole, ClaudeLaunchFileRole];
  },
): string {
  const windows = input.platform === 'win32';
  const js = `${pair.baseName}.js`;
  const stub = `${pair.baseName}.${windows ? 'cmd' : 'sh'}`;
  const nodePath = input.binaries.nodeExecutablePath;
  files.push(
    { path: js, content: pair.jsSource, mode: 'private', role: pair.roles[0] },
    {
      path: stub,
      content: windows
        ? buildWindowsNodeStub(js, nodePath)
        : buildPosixNodeStub(js, nodePath),
      mode: 'executable',
      role: pair.roles[1],
    },
  );
  return claudeLaunchRuntimePath(input, stub);
}

/**
 * The folder of the no-op `caffeinate` shim a launch stages, put first on
 * PATH: Darwin only, unless the preference turns it off.
 */
export function claudeCaffeinateBinDir(input: {
  readonly platform: ClaudeLaunchPlatform;
  readonly runtimeDir: string;
  readonly preventClaudeNativeCaffeinate?: boolean;
}): string | undefined {
  if (
    input.platform !== 'darwin' ||
    input.preventClaudeNativeCaffeinate === false
  )
    return undefined;
  return claudeLaunchRuntimePath(input, 'bin');
}

/** Claude's own `caffeinate` is a no-op on Darwin when the preference asks. */
function stageNoopCaffeinateShim(
  files: StagedClaudeLaunchFile[],
  input: ClaudeLaunchStagingInput,
): string[] {
  const binDir = claudeCaffeinateBinDir(input);
  if (binDir === undefined) return [];
  files.push({
    path: 'bin/caffeinate',
    content: CAFFEINATE_SHIM,
    mode: 'executable',
    role: 'caffeinate-shim',
  });
  return [binDir];
}

interface HookMatcher {
  matcher: string;
  hooks: { type: 'command'; command: string; timeout: number }[];
}

function hookEntry(command: string, timeout: number): HookMatcher[] {
  return [{ matcher: '*', hooks: [{ type: 'command', command, timeout }] }];
}

function buildSettings(
  input: ClaudeLaunchStagingInput,
  callbackStub: string,
  rtkStub: string,
): Record<string, unknown> {
  const callback = (event: string): string =>
    `${quoteCommandPath(input.platform, callbackStub)} ${event}`;
  return {
    // Suppresses harness-native auto-memory only while the opt-in local
    // memory preference is enabled (CAN-1969).
    ...(input.suppressNativeAutoMemory ? { autoMemoryEnabled: false } : {}),
    permissions: {
      // This flag-tier rule outranks repository permission allowlists. It is a
      // fail-closed fallback if repository settings disable the Canopy hook.
      ...(input.approvalMode !== 'full-access' ? { ask: ['*'] } : {}),
      skipDangerousModePermissionPrompt: true,
    },
    hooks: {
      SessionStart: hookEntry(callback('SessionStart'), 5),
      UserPromptSubmit: hookEntry(callback('UserPromptSubmit'), 5),
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: quoteCommandPath(input.platform, rtkStub),
              timeout: 2,
            },
          ],
        },
        ...(input.approvalHookEnabled !== false
          ? hookEntry(
              callback('PreToolUse'),
              CLAUDE_APPROVAL_HOOK_TIMEOUT_SECONDS,
            )
          : []),
      ],
      PostToolUse: hookEntry(callback('PostToolUse'), 5),
      Stop: hookEntry(callback('Stop'), 10),
      StopFailure: hookEntry(callback('StopFailure'), 10),
      SubagentStart: hookEntry(callback('SubagentStart'), 5),
      SubagentStop: hookEntry(callback('SubagentStop'), 10),
      Notification: hookEntry(callback('Notification'), 5),
      SessionEnd: hookEntry(callback('SessionEnd'), 10),
      PostCompact: hookEntry(callback('PostCompact'), 10),
    },
    sandbox: {
      ripgrep: {
        command: input.binaries.ripgrepBinaryPath,
      },
    },
  };
}

function buildMcpServers(
  input: ClaudeLaunchStagingInput,
): Record<string, unknown> {
  const reserved = input.canopyMcpServerName;
  const mcpServers: Record<string, unknown> = {
    [reserved]: {
      type: 'http',
      url: input.endpoint.mcpUrl,
      headers: {
        Authorization: input.authTokenByReference
          ? `Bearer \${${input.brand.integrationTokenEnvVar}}`
          : `Bearer ${input.authToken}`,
      },
    },
  };
  for (const [name, server] of Object.entries(input.mcpServers ?? {})) {
    const targetName =
      name === reserved ? `${reserved}_${MCP_CONFLICT_SUFFIX}` : name;
    if (targetName !== name)
      input.warn(
        `Resolved MCP server "${name}" conflicts with the reserved terminal ${input.brand.displayName} entry; renamed to "${targetName}".`,
      );
    mcpServers[targetName] = server;
  }
  return mcpServers;
}

type ResolvedPermission = ClaudeLaunchPermission & {
  readonly allowDangerouslySkipPermissions: boolean;
};

export function resolveClaudeLaunchPermission(input: {
  readonly permission?: ClaudeLaunchPermission;
  readonly planMode?: boolean;
}): ResolvedPermission {
  if (input.permission)
    return { allowDangerouslySkipPermissions: false, ...input.permission };
  if (input.planMode)
    return { permissionMode: 'plan', allowDangerouslySkipPermissions: false };
  // Tool decisions are returned by the Canopy PreToolUse hook. Keep Claude's
  // native bypass/accept modes disabled so they cannot skip the application
  // policy session.
  return { allowDangerouslySkipPermissions: false };
}

function buildInteractiveArgs(
  input: InteractiveClaudeTerminalLaunchInput,
  paths: { settingsPath: string; mcpConfigPath: string },
): string[] {
  const permission = resolveClaudeLaunchPermission(input);
  const args = [
    '--settings',
    paths.settingsPath,
    '--mcp-config',
    paths.mcpConfigPath,
    '--strict-mcp-config',
    '--setting-sources',
    input.settingSources.join(','),
    '--managed-settings',
    JSON.stringify(claudeManagedSettingsGuard()),
  ];
  if (permission.allowDangerouslySkipPermissions)
    args.push('--allow-dangerously-skip-permissions');
  if (permission.permissionMode)
    args.push('--permission-mode', permission.permissionMode);
  // Pass even when empty: `--tools ""` disables all built-in tools, which is
  // how a read-only/no-tools posture is enforced.
  if (permission.tools !== undefined)
    args.push('--tools', permission.tools.join(','));
  if (permission.allowedTools && permission.allowedTools.length > 0)
    args.push('--allowedTools', permission.allowedTools.join(','));
  args.push(
    '--disallowedTools',
    Array.from(
      new Set([...(permission.disallowedTools ?? []), 'ScheduleWakeup']),
    ).join(','),
  );
  if (input.maxTurns && input.maxTurns > 0)
    args.push('--max-turns', String(input.maxTurns));
  if (input.resumeExistingSession) args.push('--resume', input.sdkSessionId);
  else args.push('--session-id', input.sdkSessionId);
  if (input.model) args.push('--model', input.model);
  if (input.thinking.effort) args.push('--effort', input.thinking.effort);
  if (input.systemPromptAppend)
    args.push('--append-system-prompt', input.systemPromptAppend);
  if (input.initialPrompt) args.push('--', input.initialPrompt);
  return args;
}

function compactEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env))
    if (key !== 'ELECTRON_RUN_AS_NODE' && typeof value === 'string')
      result[key] = value;
  return result;
}

function buildInteractiveEnv(
  input: InteractiveClaudeTerminalLaunchInput,
  baseUrl: string,
  binaries: ClaudeLaunchRuntimeBinaries,
): Record<string, string> {
  const { brand } = input;
  // The trusted Node path is the launch's own; an override never replaces it.
  const withheld = new Set(
    brand.envCandidates('ELECTRON_NODE_PATH').map((name) => name.toUpperCase()),
  );
  const override: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.claudeEnvOverride ?? {}))
    if (!withheld.has(name.toUpperCase())) override[name] = value;
  return compactEnv({
    [brand.envName('CLAUDE_TERMINAL_MODE')]: '1',
    [brand.envName('PROJECT_ID')]: input.projectId,
    [brand.envName('WORKTREE_ID')]: input.worktreeId,
    [brand.envName('CHAT_ID')]: input.chatId,
    [brand.envName('CLAUDE_SESSION_ID')]: input.sdkSessionId,
    [brand.envName('DESKTOP_INTEGRATION_BASE_URL')]: baseUrl,
    [brand.envName('DESKTOP_INTEGRATION_SESSION_KEY')]: input.sessionKey,
    ...(!input.authTokenByReference && {
      [brand.integrationTokenEnvVar]: input.authToken,
    }),
    [brand.envName('RTK_BINARY_PATH')]: binaries.rtkBinaryPath,
    [brand.envName('PREF_RTK_ENABLED')]:
      input.rtkEnabled === false ? 'false' : 'true',
    ...binaries.rtkManagedEnv,
    ...override,
    [brand.envName('ELECTRON_NODE_PATH')]: input.binaries.nodeExecutablePath,
  });
}

/**
 * Env names a launch's MCP servers never receive: every branded spelling of
 * the hook token's and of the launch's own keys.
 */
export function claudeLaunchWithheldEnvNames(
  brand: ClaudeLaunchBrand,
): string[] {
  return [
    brand.integrationTokenEnvVar,
    ...[
      'DESKTOP_INTEGRATION_TOKEN',
      'DESKTOP_INTEGRATION_BASE_URL',
      'DESKTOP_INTEGRATION_SESSION_KEY',
      'ELECTRON_NODE_PATH',
      'RTK_BINARY_PATH',
      'PREF_RTK_ENABLED',
      'CLAUDE_TERMINAL_MODE',
      'CLAUDE_SESSION_ID',
      'PROJECT_ID',
      'WORKTREE_ID',
      'CHAT_ID',
    ].flatMap((suffix) => brand.envCandidates(suffix)),
  ];
}

/**
 * Stages a launch's files. A malformed endpoint throws before anything is
 * staged.
 */
export function stageClaudeLaunch(
  input: ClaudeLaunchStagingInput,
): ClaudeLaunchStaging {
  const { brand } = input;
  if (!URL.canParse(input.endpoint.mcpUrl))
    throw new TypeError('The launch MCP endpoint is not a URL.');
  const files: StagedClaudeLaunchFile[] = [];
  const settingsName = `${brand.internalName}-settings.json`;
  const mcpConfigName = `${brand.internalName}-mcp.json`;
  const tokenSource: ClaudeHookTokenSource =
    input.tokenTransport === 'mcp-config-file'
      ? {
          kind: 'mcp-config-file',
          fileName: mcpConfigName,
          serverName: input.canopyMcpServerName,
        }
      : { kind: 'env', envVar: brand.integrationTokenEnvVar };

  const callbackStub = stageHookScriptPair(files, input, {
    baseName: `${brand.internalName}-hook-callback`,
    jsSource: buildClaudeHookCallbackScript({
      hookUrl: input.endpoint.hookUrl,
      tokenSource,
    }),
    roles: ['hook-callback-script', 'hook-callback-stub'],
  });
  const rtkStub = stageHookScriptPair(files, input, {
    baseName: 'rtk-hook-wrapper',
    jsSource: buildRtkHookWrapperScript({
      rtkBinaryPathEnvVar: brand.envName('RTK_BINARY_PATH'),
      rtkEnabledEnvVar: brand.envName('PREF_RTK_ENABLED'),
      windowsHide: input.platform === 'win32',
      requireAbsoluteBinary: input.tokenTransport === 'mcp-config-file',
    }),
    roles: ['rtk-hook-script', 'rtk-hook-stub'],
  });
  const pathPrepend = stageNoopCaffeinateShim(files, input);

  // Only the thinking flags Claude takes; nothing else reaches the settings.
  const baseSettings = {
    ...buildSettings(input, callbackStub, rtkStub),
    ...(input.thinking.ultracode !== undefined && {
      ultracode: input.thinking.ultracode,
    }),
  };
  const merged = mergeWorkerPluginLaunch(
    { settings: baseSettings, mcpServers: buildMcpServers(input) },
    input.plugins,
    {
      reservedServerNames: [
        input.canopyMcpServerName,
        `${input.canopyMcpServerName}_${MCP_CONFLICT_SUFFIX}`,
      ],
      withheldEnvNames: claudeLaunchWithheldEnvNames(brand),
      platform: input.platform,
    },
  );
  const settings = input.extendSettings
    ? input.extendSettings(merged.settings)
    : merged.settings;

  files.push(
    {
      path: settingsName,
      content: JSON.stringify(settings, null, 2),
      mode: 'private',
      role: 'settings',
    },
    {
      path: mcpConfigName,
      content: JSON.stringify({ mcpServers: merged.mcpServers }, null, 2),
      mode: 'private',
      role: 'mcp-config',
    },
    {
      path: 'runtime.json',
      content: JSON.stringify(
        {
          version: 1,
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          chatId: input.chatId,
          sessionKey: input.sessionKey,
          sdkSessionId: input.sdkSessionId,
          createdAt: input.now(),
        },
        null,
        2,
      ),
      mode: 'private',
      role: 'runtime',
    },
    {
      path: `${brand.internalName}-env.json`,
      content: JSON.stringify(
        {
          [brand.envName('CLAUDE_TERMINAL_MODE')]: '1',
          [brand.envName('PROJECT_ID')]: input.projectId,
          [brand.envName('WORKTREE_ID')]: input.worktreeId,
          [brand.envName('CHAT_ID')]: input.chatId,
          [brand.envName('CLAUDE_SESSION_ID')]: input.sdkSessionId,
        },
        null,
        2,
      ),
      mode: 'private',
      role: 'env',
    },
  );

  return {
    pathPrepend,
    settingsPath: claudeLaunchRuntimePath(input, settingsName),
    mcpConfigPath: claudeLaunchRuntimePath(input, mcpConfigName),
    files,
  };
}

/**
 * An interactive Claude terminal's launch (Electron main): the staged files,
 * the CLI args and env as Electron main always built them, the hook token in
 * the terminal env.
 */
export function assembleInteractiveClaudeTerminalLaunch(
  input: InteractiveClaudeTerminalLaunchInput,
): ClaudeLaunchAssembly {
  // A malformed endpoint fails before anything is staged.
  const baseUrl = new URL(input.endpoint.mcpUrl).origin;
  const staging = stageClaudeLaunch(input);
  return {
    ...staging,
    args: buildInteractiveArgs(input, staging),
    command: (binaries) => ({
      executable: binaries.claudeBinaryPath,
      env: buildInteractiveEnv(input, baseUrl, binaries),
    }),
  };
}
