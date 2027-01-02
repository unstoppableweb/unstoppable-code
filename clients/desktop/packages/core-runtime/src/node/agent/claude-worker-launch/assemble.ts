import { posix, win32 } from 'node:path';
import {
  buildClaudeHookCallbackScript,
  buildClaudeMcpHeadersHelperScript,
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

export const CLAUDE_APPROVAL_HOOK_TIMEOUT_SECONDS = 600;

export const CLAUDE_NEVER_MATCHING_DENY_RULE =
  'Bash(canopy-never-matches-7f3a)';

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
  readonly binaries: ClaudeLaunchStagingBinaries;
  readonly endpoint: ClaudeLaunchEndpoint;
  readonly tokenTransport: ClaudeHookTokenTransport;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly cwd: string;
  readonly runtimeDir: string;
  readonly sessionKey: string;
  readonly authToken: string;
  readonly authTokenByReference?: true;
  readonly sdkSessionId: string;
  readonly approvalMode?: string;
  readonly thinking: ClaudeLaunchThinking;
  readonly preventClaudeNativeCaffeinate?: boolean;
  readonly canopyMcpServerName: string;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly mcpHeadersHelper?: {
    readonly url: string;
    readonly refs: ReadonlyMap<string, string>;
  };
  readonly approvalHookEnabled?: boolean;
  readonly suppressNativeAutoMemory: boolean;
  readonly plugins?: ClaudeWorkerPluginResolution;
  readonly extendSettings?: (
    settings: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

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
  readonly files: readonly StagedClaudeLaunchFile[];
}

export interface ClaudeLaunchCommand {
  readonly executable: string;
  readonly env: Record<string, string>;
}

export interface ClaudeLaunchAssembly extends ClaudeLaunchStaging {
  readonly args: string[];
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
    ...(input.suppressNativeAutoMemory ? { autoMemoryEnabled: false } : {}),
    permissions: {
      ...(input.approvalMode !== 'full-access' ? { ask: ['*'] } : {}),
    },
    skipDangerousModePermissionPrompt: true,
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

export const CLAUDE_MCP_HEADERS_HELPER_PLACEHOLDER_AUTHORIZATION =
  'Bearer mcp-headers-helper-unavailable';
const MCP_HEADERS_HELPER_REF = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withHeadersHelper(server: unknown, command: string): unknown {
  if (!isRecord(server)) return server;
  const { headers, ...rest } = server;
  const authorization = isRecord(headers)
    ? Object.keys(headers).find(
        (name) => name.toLowerCase() === 'authorization',
      )
    : undefined;
  return {
    ...rest,
    ...(authorization !== undefined && {
      headers: {
        [authorization]: CLAUDE_MCP_HEADERS_HELPER_PLACEHOLDER_AUTHORIZATION,
      },
    }),
    headersHelper: command,
  };
}

function buildMcpServers(
  input: ClaudeLaunchStagingInput,
  headersHelperStub: string | undefined,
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
    const ref = input.mcpHeadersHelper?.refs.get(name);
    mcpServers[targetName] =
      ref !== undefined && headersHelperStub !== undefined
        ? withHeadersHelper(
            server,
            `${quoteCommandPath(input.platform, headersHelperStub)} ${ref}`,
          )
        : server;
  }
  return mcpServers;
}

function stageMcpHeadersHelper(
  files: StagedClaudeLaunchFile[],
  input: ClaudeLaunchStagingInput,
): string | undefined {
  const helper = input.mcpHeadersHelper;
  if (helper === undefined || helper.refs.size === 0) return undefined;
  if (input.tokenTransport !== 'env')
    throw new TypeError(
      'The MCP headers helper needs the token in the launch env.',
    );
  if (!URL.canParse(helper.url))
    throw new TypeError('The MCP headers endpoint is not a URL.');
  for (const ref of helper.refs.values())
    if (!MCP_HEADERS_HELPER_REF.test(ref))
      throw new TypeError('An MCP headers route reference is malformed.');
  return stageHookScriptPair(files, input, {
    baseName: `${input.brand.internalName}-mcp-headers`,
    jsSource: buildClaudeMcpHeadersHelperScript({
      headersUrl: helper.url,
      tokenEnvVar: input.brand.integrationTokenEnvVar,
    }),
    roles: ['mcp-headers-helper-script', 'mcp-headers-helper-stub'],
  });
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
      platform: input.platform,
      cwd: input.cwd,
      requireAbsoluteBinary: input.tokenTransport === 'mcp-config-file',
    }),
    roles: ['rtk-hook-script', 'rtk-hook-stub'],
  });
  const headersHelperStub = stageMcpHeadersHelper(files, input);
  const pathPrepend = stageNoopCaffeinateShim(files, input);

  const baseSettings = {
    ...buildSettings(input, callbackStub, rtkStub),
    ...(input.thinking.ultracode !== undefined && {
      ultracode: input.thinking.ultracode,
    }),
  };
  const merged = mergeWorkerPluginLaunch(
    {
      settings: baseSettings,
      mcpServers: buildMcpServers(input, headersHelperStub),
    },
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

export function assembleInteractiveClaudeTerminalLaunch(
  input: InteractiveClaudeTerminalLaunchInput,
): ClaudeLaunchAssembly {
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
