import type { CoreAgentClaudeWorkerRuntimeFile } from '@canopy/protocol/canopy-core';
import {
  claudeCaffeinateBinDir,
  claudeLaunchRuntimePath,
  claudeLaunchWithheldEnvNames,
  stageClaudeLaunch,
} from './assemble';
import { buildClaudeWorkerArgs, type ClaudeWorkerCliOptions } from './argv';
import {
  buildClaudeWorkerEnv,
  CLAUDE_WORKER_ROUTED_MODEL_ENV,
  isClaudeWorkerAbsolutePath,
} from './env';
import {
  normalizeWorkerPluginResolution,
  workerMcpServerEntry,
} from './plugins';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchBinaries,
  type ClaudeLaunchBrand,
  type ClaudeLaunchPermission,
  type ClaudeLaunchPlatform,
  type ClaudeLaunchSettingSource,
  type ClaudeLaunchThinking,
  type ClaudeWorkerPluginPort,
  type ClaudeWorkerPluginResolution,
} from './types';

export const CLAUDE_WORKER_MODEL_BLOCKED_MESSAGE =
  'This model is blocked by your organization policy.';

const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]+)$/;

export interface ClaudeWorkerLaunchRoute {
  readonly url: string;
  readonly hookUrl: string;
  readonly authorization: string;
}

export interface ClaudeWorkerModelPolicyPort {
  resolveModel(request: {
    readonly model?: string;
    readonly projectId: string;
    readonly worktreeId: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly allowed: boolean; readonly model?: string }>;
}

export interface ClaudeWorkerLaunchPorts {
  readonly brand: ClaudeLaunchBrand & {
    readonly toolsNamespace: string;
  };
  readonly binaries: ClaudeLaunchBinaries;
  readonly claudeConfigDir?: string;
  readonly modelPolicy: ClaudeWorkerModelPolicyPort;
  readonly plugins: ClaudeWorkerPluginPort;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

export interface ClaudeWorkerLaunchInput {
  readonly platform: ClaudeLaunchPlatform;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly route: ClaudeWorkerLaunchRoute;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly cwd: string;
  readonly runtimeDir: string;
  readonly sessionKey: string;
  readonly sdkSessionId: string;
  readonly resumeExistingSession: boolean;
  readonly permission?: ClaudeLaunchPermission;
  readonly settingSources: readonly ClaudeLaunchSettingSource[];
  readonly maxTurns?: number;
  readonly model?: string;
  readonly thinking: ClaudeLaunchThinking;
  readonly systemPromptAppend?: string;
  readonly initialPrompt?: string;
  readonly rtkEnabled?: boolean;
  readonly preventClaudeNativeCaffeinate: boolean;
  readonly suppressNativeAutoMemory: boolean;
  readonly canopyMcpServerName?: string;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly claudeEnvOverride?: Readonly<Record<string, string>>;
  readonly networkEnv?: Readonly<Record<string, string | undefined>>;
  readonly githubToken?: string;
  readonly signal?: AbortSignal;
}

export interface ClaudeWorkerLaunchConfig {
  readonly executable: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly pathPrepend: string[];
  readonly cwd: string;
  readonly runtimeDir: string;
  readonly settingsPath: string;
  readonly mcpConfigPath: string;
  readonly sessionKey: string;
  readonly sdkSessionId: string;
}

export interface ClaudeWorkerLaunch {
  readonly config: ClaudeWorkerLaunchConfig;
  readonly stagedFiles: readonly CoreAgentClaudeWorkerRuntimeFile[];
  readonly plugins:
    | { readonly admitted: true }
    | { readonly admitted: false; readonly reason: string };
}

async function resolvePlugins(
  ports: ClaudeWorkerLaunchPorts,
  input: ClaudeWorkerLaunchInput,
): Promise<ClaudeWorkerPluginResolution> {
  try {
    return normalizeWorkerPluginResolution(
      await ports.plugins.resolveWorkerPlugins({
        sessionId: input.sdkSessionId,
        workspacePath: input.cwd,
        harness: 'claude',
        platform: input.platform,
      }),
    );
  } catch {
    return { ok: false, reason: 'plugin-port-failed' };
  }
}

function validPolicyModel(answer: { readonly model?: unknown }): boolean {
  return (
    !Object.prototype.hasOwnProperty.call(answer, 'model') ||
    answer.model === undefined ||
    typeof answer.model === 'string'
  );
}

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function refuseOption(what: string): never {
  throw new ClaudeWorkerLaunchRefusedError(
    'invalid_option_value',
    `The Claude worker launch has an invalid ${what}.`,
  );
}

function checkLaunchShape(input: ClaudeWorkerLaunchInput): void {
  for (const [what, value] of [
    ['runtime folder', input.runtimeDir],
    ['working folder', input.cwd],
  ] as const)
    if (!isClaudeWorkerAbsolutePath(input.platform, value)) refuseOption(what);
  if (input.platform === 'win32' && input.runtimeDir.includes('%'))
    refuseOption('runtime folder');
  const ultracode = input.thinking.ultracode;
  if (ultracode !== undefined && typeof ultracode !== 'boolean')
    refuseOption('thinking setting');
}

function checkedMcpServers(
  servers: Readonly<Record<string, unknown>> | undefined,
  brand: ClaudeWorkerLaunchPorts['brand'],
  platform: ClaudeLaunchPlatform,
  reservedName: string,
): Record<string, unknown> | undefined {
  if (servers === undefined) return undefined;
  if (
    Object.prototype.hasOwnProperty.call(servers, reservedName) &&
    Object.prototype.hasOwnProperty.call(servers, `${reservedName}_resolved`)
  )
    refuseOption('MCP server name');
  const withheld = claudeLaunchWithheldEnvNames(brand);
  const result: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (PROTOTYPE_KEYS.has(name) || name.length === 0 || name.length > 128)
      refuseOption('MCP server name');
    const checked = workerMcpServerEntry(entry, withheld, platform);
    if (checked === undefined) refuseOption('MCP server entry');
    result[name] = checked;
  }
  return result;
}

export async function buildClaudeWorkerLaunch(
  input: ClaudeWorkerLaunchInput,
  ports: ClaudeWorkerLaunchPorts,
): Promise<ClaudeWorkerLaunch> {
  const token = BEARER.exec(input.route.authorization)?.[1];
  if (token === undefined)
    throw new ClaudeWorkerLaunchRefusedError(
      'endpoint_authorization_invalid',
      'The Claude worker route has no bearer token.',
    );
  if (input.settingSources.length > 0)
    throw new ClaudeWorkerLaunchRefusedError(
      'setting_sources_unsupported',
      'Claude settings sources are not supported for this worker.',
    );
  checkLaunchShape(input);
  if (
    !isClaudeWorkerAbsolutePath(input.platform, ports.binaries.claudeBinaryPath)
  )
    refuseOption('Claude executable');
  if (
    !isClaudeWorkerAbsolutePath(
      input.platform,
      ports.binaries.ripgrepBinaryPath,
    )
  )
    refuseOption('ripgrep executable');
  const canopyMcpServerName =
    input.canopyMcpServerName ?? ports.brand.toolsNamespace;
  const mcpServers = checkedMcpServers(
    input.mcpServers,
    ports.brand,
    input.platform,
    canopyMcpServerName,
  );
  if (!URL.canParse(input.route.url) || !URL.canParse(input.route.hookUrl))
    refuseOption('route');
  const routeOrigin = new URL(input.route.url).origin;
  if (new URL(input.route.hookUrl).origin !== routeOrigin)
    refuseOption('route');
  const env = buildClaudeWorkerEnv({
    platform: input.platform,
    brand: ports.brand,
    hostEnv: input.hostEnv,
    integrationBaseUrl: routeOrigin,
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
    sdkSessionId: input.sdkSessionId,
    sessionKey: input.sessionKey,
    nodeExecutablePath: ports.binaries.nodeExecutablePath,
    rtkBinaryPath: ports.binaries.rtkBinaryPath,
    rtkManagedEnv: ports.binaries.rtkManagedEnv,
    rtkEnabled: input.rtkEnabled === true,
    ...(ports.binaries.gitBashPath !== undefined && {
      gitBashPath: ports.binaries.gitBashPath,
    }),
    ...(claudeCaffeinateBinDir(input) !== undefined && {
      caffeinateBinDir: claudeCaffeinateBinDir(input),
    }),
    ...(ports.claudeConfigDir !== undefined && {
      claudeConfigDir: ports.claudeConfigDir,
    }),
    ...(input.networkEnv !== undefined && { networkEnv: input.networkEnv }),
    ...(input.claudeEnvOverride !== undefined && {
      providerEnv: input.claudeEnvOverride,
    }),
    ...(input.githubToken !== undefined && { githubToken: input.githubToken }),
  });
  const settingsName = `${ports.brand.internalName}-settings.json`;
  const mcpConfigName = `${ports.brand.internalName}-mcp.json`;
  const join = (name: string): string => claudeLaunchRuntimePath(input, name);
  const cli = (model: string | undefined): ClaudeWorkerCliOptions => ({
    platform: input.platform,
    settingsPath: join(settingsName),
    mcpConfigPath: join(mcpConfigName),
    ...(input.permission && { permission: input.permission }),
    ...(input.maxTurns !== undefined && { maxTurns: input.maxTurns }),
    sessionId: input.sdkSessionId,
    resumeExistingSession: input.resumeExistingSession,
    ...(model !== undefined && { model }),
    ...(input.thinking.effort !== undefined && {
      effort: input.thinking.effort,
    }),
    ...(input.systemPromptAppend !== undefined && {
      appendSystemPrompt: input.systemPromptAppend,
    }),
    ...(input.initialPrompt !== undefined && {
      initialPrompt: input.initialPrompt,
    }),
  });
  buildClaudeWorkerArgs(cli(input.model));

  const policy = await ports.modelPolicy.resolveModel({
    ...(input.model !== undefined && { model: input.model }),
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    ...(input.signal && { signal: input.signal }),
  });
  input.signal?.throwIfAborted();
  if (
    policy.allowed !== true ||
    !validPolicyModel(policy) ||
    (input.model !== undefined &&
      policy.model !== undefined &&
      policy.model !== input.model)
  )
    throw new ClaudeWorkerLaunchRefusedError(
      'model_blocked',
      CLAUDE_WORKER_MODEL_BLOCKED_MESSAGE,
    );
  const args = buildClaudeWorkerArgs(cli(policy.model ?? input.model));
  for (const target of new Set(
    CLAUDE_WORKER_ROUTED_MODEL_ENV.flatMap((name) => {
      const value = env[name];
      return value !== undefined ? [value] : [];
    }),
  )) {
    const routed = await ports.modelPolicy.resolveModel({
      model: target,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      ...(input.signal && { signal: input.signal }),
    });
    input.signal?.throwIfAborted();
    if (
      routed.allowed !== true ||
      !validPolicyModel(routed) ||
      (routed.model !== undefined && routed.model !== target)
    )
      throw new ClaudeWorkerLaunchRefusedError(
        'model_blocked',
        CLAUDE_WORKER_MODEL_BLOCKED_MESSAGE,
      );
  }
  const plugins = await resolvePlugins(ports, input);
  input.signal?.throwIfAborted();

  const staging = stageClaudeLaunch({
    platform: input.platform,
    brand: ports.brand,
    binaries: ports.binaries,
    endpoint: { mcpUrl: input.route.url, hookUrl: input.route.hookUrl },
    tokenTransport: 'mcp-config-file',
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
    cwd: input.cwd,
    runtimeDir: input.runtimeDir,
    sessionKey: input.sessionKey,
    authToken: token,
    sdkSessionId: input.sdkSessionId,
    thinking: {
      ...(input.thinking.ultracode !== undefined && {
        ultracode: input.thinking.ultracode,
      }),
    },
    preventClaudeNativeCaffeinate: input.preventClaudeNativeCaffeinate,
    canopyMcpServerName,
    ...(mcpServers && { mcpServers }),
    approvalHookEnabled: true,
    suppressNativeAutoMemory: input.suppressNativeAutoMemory,
    plugins,
    now: ports.now,
    warn: ports.warn,
  });
  return {
    config: {
      executable: ports.binaries.claudeBinaryPath,
      args,
      env,
      pathPrepend: staging.pathPrepend,
      cwd: input.cwd,
      runtimeDir: input.runtimeDir,
      settingsPath: staging.settingsPath,
      mcpConfigPath: staging.mcpConfigPath,
      sessionKey: input.sessionKey,
      sdkSessionId: input.sdkSessionId,
    },
    stagedFiles: staging.files.map(({ path, content, mode }) => ({
      path,
      content,
      mode,
    })),
    plugins:
      plugins.ok === true
        ? { admitted: true }
        : { admitted: false, reason: plugins.reason },
  };
}
