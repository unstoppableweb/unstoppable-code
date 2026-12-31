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
  type ClaudeWorkerNetworkProxy,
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

/*
 * The daemon Claude worker launch (CAN-9909 B3a-v2): the shared staging behind
 * host ports, wired to the worker's B1 route on the daemon Canopy tool server.
 * The hook callback reads its bearer from the 0600 MCP config, never from the
 * Claude process's env. The env is an allowlist built from `{}` (env.ts) and
 * the args a closed typed schema emitted as `--option=value` (argv.ts), so no
 * caller env or argv can switch Claude's hooks off. Inert until the daemon
 * worker runner (B4) calls it.
 *
 * B4 handoff: spawn with exactly `config.env` (TerminalEngine
 * `environmentOverride: launch.config.env`), never merged over the daemon's
 * own env, `host.environment.base()` or `getEnhancedEnv()`, and with no
 * rewrite of TERM, COLORTERM or LANG. `config.env.PATH` already starts with
 * `pathPrepend`; a host that prepends it again must skip an entry PATH
 * already has.
 */

export const CLAUDE_WORKER_MODEL_BLOCKED_MESSAGE =
  'This model is blocked by your organization policy.';

const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]+)$/;

/** The worker's B1 route (DaemonClaudeWorkerRouteRegistration). */
export interface ClaudeWorkerLaunchRoute {
  readonly url: string;
  readonly hookUrl: string;
  /** `Bearer <token>`, for both the MCP and hook endpoints. */
  readonly authorization: string;
}

/**
 * Checks the model before anything is staged. `model` in the answer pins one:
 * an unset request under an active organization policy is pinned to the
 * default, so a model no check saw never reaches the CLI. Without it, the
 * launch runs the requested model the port checked.
 */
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
    /** The launch's own MCP entry name by default. */
    readonly toolsNamespace: string;
  };
  readonly binaries: ClaudeLaunchBinaries;
  /**
   * A daemon-chosen Claude config folder (an isolated home); a caller or the
   * host env never sets `CLAUDE_CONFIG_DIR`.
   */
  readonly claudeConfigDir?: string;
  /** The daemon's network proxy; ambient proxy env is never inherited. */
  readonly networkProxy?: ClaudeWorkerNetworkProxy;
  readonly modelPolicy: ClaudeWorkerModelPolicyPort;
  /** The default refuses (createRefusingClaudeWorkerPluginPort). */
  readonly plugins: ClaudeWorkerPluginPort;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

export interface ClaudeWorkerLaunchInput {
  readonly platform: ClaudeLaunchPlatform;
  /**
   * The host's env snapshot: only the allowlist's OS basics are read from it
   * (PATH, HOME, TMPDIR, locale, TERM, the Windows basics), never anything
   * that steers Claude.
   */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly route: ClaudeWorkerLaunchRoute;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly cwd: string;
  /** The worker's claude_worker_runtime folder, as the daemon resolved it. */
  readonly runtimeDir: string;
  readonly sessionKey: string;
  /** A UUID. */
  readonly sdkSessionId: string;
  readonly resumeExistingSession: boolean;
  readonly permission?: ClaudeLaunchPermission;
  /**
   * Must be `[]`: ambient user, project or local settings can enable plugins
   * and Mods outside the plugin port, so B3a refuses any (B3b admits them).
   */
  readonly settingSources: readonly ClaudeLaunchSettingSource[];
  readonly maxTurns?: number;
  readonly model?: string;
  readonly thinking: ClaudeLaunchThinking;
  /** Never starts with `-` (refused). */
  readonly systemPromptAppend?: string;
  /** Never starts with `-` (refused). */
  readonly initialPrompt?: string;
  /** RTK's Bash rewrite; off unless true. */
  readonly rtkEnabled?: boolean;
  readonly preventClaudeNativeCaffeinate: boolean;
  readonly suppressNativeAutoMemory: boolean;
  readonly canopyMcpServerName?: string;
  /** Pre-resolved MCP servers (a pipeline step's); a clash is renamed. */
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  /**
   * Provider routing only (CLAUDE_WORKER_PROVIDER_ROUTING_ENV: the base URL,
   * auth token, headers, side-model aliases): any other key is dropped, and a
   * listed key with an invalid value refuses the launch.
   */
  readonly claudeEnvOverride?: Readonly<Record<string, string>>;
  /** A host-brokered GitHub token (`GH_TOKEN`), never read from any env. */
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
  /** For ClaudeWorkerRuntimeFiles.write, in order. */
  readonly stagedFiles: readonly CoreAgentClaudeWorkerRuntimeFile[];
  /** Whether the plugin port admitted plugins, and why not. */
  readonly plugins:
    | { readonly admitted: true }
    | { readonly admitted: false; readonly reason: string };
}

async function resolvePlugins(
  ports: ClaudeWorkerLaunchPorts,
  input: ClaudeWorkerLaunchInput,
): Promise<ClaudeWorkerPluginResolution> {
  try {
    // Data from another lane: only a well-formed answer admits anything.
    return normalizeWorkerPluginResolution(
      await ports.plugins.resolveWorkerPlugins({
        sessionId: input.sdkSessionId,
        workspacePath: input.cwd,
        harness: 'claude',
        platform: input.platform,
      }),
    );
  } catch {
    // A failing port fails closed: no plugins.
    return { ok: false, reason: 'plugin-port-failed' };
  }
}

/** A policy answer's pin is absent or a string; `null` or a number is not. */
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

/** Runtime checks of the paths and settings values that are not argv. */
function checkLaunchShape(input: ClaudeWorkerLaunchInput): void {
  for (const [what, value] of [
    ['runtime folder', input.runtimeDir],
    ['working folder', input.cwd],
  ] as const)
    if (!isClaudeWorkerAbsolutePath(input.platform, value)) refuseOption(what);
  // cmd.exe expands %VAR% inside the hook command's quotes.
  if (input.platform === 'win32' && input.runtimeDir.includes('%'))
    refuseOption('runtime folder');
  const ultracode = input.thinking.ultracode;
  if (ultracode !== undefined && typeof ultracode !== 'boolean')
    refuseOption('thinking setting');
}

/**
 * A caller's pre-resolved MCP servers, rebuilt from checked fields like a
 * plugin's (typed entry, plain args, env inside the allowlist boundary).
 */
function checkedMcpServers(
  servers: Readonly<Record<string, unknown>> | undefined,
  brand: ClaudeWorkerLaunchPorts['brand'],
  platform: ClaudeLaunchPlatform,
  reservedName: string,
): Record<string, unknown> | undefined {
  if (servers === undefined) return undefined;
  // The staging renames a clash with the launch's own entry to
  // `<name>_resolved`; a caller that also names that one would lose a server
  // by input order, so the pair is refused instead.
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

/**
 * Builds a daemon Claude worker's launch: the CLI command, env and the files
 * to write into its runtime folder. Refuses (ClaudeWorkerLaunchRefusedError),
 * before anything is staged: a malformed route token, settings sources, any
 * option or listed env value outside its schema, a blocked model or a policy
 * answer naming another model, and a plugin answer with folders or a
 * reserved MCP name.
 */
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
  // The worker spawns this path as given: a bare or relative name (a
  // `CLAUDE_CODE_EXECUTABLE=claude.exe` override) would be looked up from the
  // checkout on Windows, so only an absolute path launches.
  if (
    !isClaudeWorkerAbsolutePath(input.platform, ports.binaries.claudeBinaryPath)
  )
    refuseOption('Claude executable');
  // Claude's Grep runs the settings' ripgrep command from the checkout too.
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
  // The hook sends the route's bearer: its endpoint is the route's own
  // loopback origin (checked with the env), never another host.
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
    ...(ports.networkProxy !== undefined && {
      networkProxy: ports.networkProxy,
    }),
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
  // Every caller option is checked before the policy or plugin port runs.
  buildClaudeWorkerArgs(cli(input.model));

  const policy = await ports.modelPolicy.resolveModel({
    ...(input.model !== undefined && { model: input.model }),
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    ...(input.signal && { signal: input.signal }),
  });
  input.signal?.throwIfAborted();
  // An explicit model runs as asked or not at all: an answer naming another
  // model was a check of something the caller never asked for. A pin that is
  // present but not a string (`model: null`) is malformed: omitting
  // `--model` would let Claude pick a default no check saw.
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
  // A routed alias (`sonnet` -> ANTHROPIC_DEFAULT_SONNET_MODEL, a subagent
  // model) is a model Claude runs too: each must pass the policy as asked.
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
    // No approval mode: a worker always keeps the native `ask: ['*']`
    // fallback, so a hook that never starts cannot leave a tool unasked.
    // Only the Ultra tier's boolean reaches the settings.
    thinking: {
      ...(input.thinking.ultracode !== undefined && {
        ultracode: input.thinking.ultracode,
      }),
    },
    preventClaudeNativeCaffeinate: input.preventClaudeNativeCaffeinate,
    canopyMcpServerName,
    ...(mcpServers && { mcpServers }),
    // A worker is unattended: every tool call goes to the approval hook.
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
