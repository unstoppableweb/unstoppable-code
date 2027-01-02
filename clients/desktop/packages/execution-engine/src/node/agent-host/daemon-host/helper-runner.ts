import {
  spawn as spawnChild,
  type ChildProcessByStdio,
} from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type {
  SpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import {
  WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES,
  type CanopyAgentCustodyMode,
  type WorkerAgentHelperConnectorReadUnavailableStatus,
} from '@canopy/protocol/canopy-core';
import { isThinkingLevel, type ThinkingLevel } from '@canopy/protocol/thinking';
import {
  HelperQuotaError,
  getStructuredHelperQueryErrorUsage,
} from '../../../lib/helper-error-usage';
import type { HelperUsage } from '../../../lib/helper-usage';
import type { CodexSpawnProfileRequest } from '../../codex-runtime/profile';
import type {
  CodexRuntimeAdmin,
  CodexRuntimeService,
} from '../../codex-runtime/runtime-service';
import {
  CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS,
  runCodexStructuredHelperQuery,
} from '../../lib/codex-structured-helper-query';
import {
  CONNECTOR_READ_ENV,
  ConnectorReadUnavailableError,
} from '../../lib/connector-read-helper-launch';
import {
  isIsolatedHelperOmittedEnv,
  isolatedHelperClaudeModAdmission,
} from '../../lib/isolated-helper-launch';
import { acquireDaemonAgentHostCodexRuntime } from './codex-runtime';
import { ownCodexSignIn } from './codex-turn-profile';
import { serviceLoginSettings } from './plugin-free-session';
import type { DaemonAgentHelperHarness } from './server';

export const isDaemonHelperOmittedEnv = isIsolatedHelperOmittedEnv;

export type DaemonHelperClaudeSpawn = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly killSignal: 'SIGKILL';
    readonly stdio: ['pipe', 'pipe', 'ignore'];
    readonly windowsHide: true;
  },
) => ChildProcessByStdio<Writable, Readable, null>;

export interface DaemonHelperClaudeSpawning {
  readonly environment: Readonly<Record<string, string>>;
  readonly os: 'darwin' | 'linux' | 'win32';
  readonly track: (
    child: ChildProcessByStdio<Writable, Readable, null>,
  ) => void;
  readonly spawn?: DaemonHelperClaudeSpawn;
}

export function daemonHelperClaudeChildEnv(input: {
  readonly requested: Readonly<Record<string, string | undefined>>;
  readonly environment: Readonly<Record<string, string>>;
  readonly override: Readonly<Record<string, string>> | undefined;
  readonly ambient: readonly string[];
  readonly os: 'darwin' | 'linux' | 'win32';
}): Record<string, string> {
  const fold =
    input.os === 'win32'
      ? (name: string): string => name.toUpperCase()
      : (name: string): string => name;
  const filtered = new Map<string, readonly [string, string]>();
  for (const [name, value] of Object.entries(input.environment))
    filtered.set(fold(name), [name, value]);
  const overridden = new Set(Object.keys(input.override ?? {}).map(fold));
  const ambient = new Set(input.ambient.map(fold));
  const kept = new Map<string, readonly [string, string]>();
  for (const [key, entry] of filtered)
    if (!isDaemonHelperOmittedEnv(entry[0])) kept.set(key, entry);
  for (const [name, value] of Object.entries(input.requested)) {
    if (value === undefined || isDaemonHelperOmittedEnv(name)) continue;
    const key = fold(name);
    if (overridden.has(key) || key === 'PATH' || !ambient.has(key)) {
      kept.delete(key);
      kept.set(key, [name, value]);
      continue;
    }
    const allowed = filtered.get(key);
    kept.delete(key);
    if (allowed) kept.set(key, allowed);
  }
  return Object.fromEntries(kept.values());
}

function usageOf(usage: HelperUsage | undefined): HelperUsage {
  const out: HelperUsage = {};
  if (!usage) return out;
  for (const [key, value] of Object.entries(usage))
    if (typeof value === 'number') out[key as keyof HelperUsage] = value;
  return out;
}

function connectorReadUnavailableStatusOf(
  error: unknown,
): WorkerAgentHelperConnectorReadUnavailableStatus | undefined {
  if (error instanceof ConnectorReadUnavailableError) return error.status;
  if (
    error instanceof Error &&
    error.name === 'ConnectorReadUnavailableError' &&
    'status' in error
  ) {
    const status: unknown = Reflect.get(error, 'status');
    return WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES.find(
      (entry) => entry === status,
    );
  }
  return undefined;
}

export function createClaudeHelperHarness(
  spawning?: DaemonHelperClaudeSpawning,
  custody?: CanopyAgentCustodyMode,
): DaemonAgentHelperHarness {
  return {
    async run({ helper, signal, onEvent }) {
      const abortController = new AbortController();
      const abort = (): void => abortController.abort(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      const candidates: unknown[] = [];
      const connectorRead = helper.connectorRead;
      const plainSettings = custody === 'desktop' && !helper.serviceLogin;
      try {
        const routeEnv =
          helper.envOverride ??
          (!connectorRead && helper.provider === 'claude' && plainSettings
            ? await userSettingsRouteEnv(spawning?.environment ?? process.env)
            : undefined);
        const spawnOverride = connectorRead ? CONNECTOR_READ_ENV : routeEnv;
        const { runClaudeStructuredHelperQuery } =
          await import('../../lib/claude-structured-helper-query');
        const { usage } = await runClaudeStructuredHelperQuery({
          provider: helper.provider === 'ollama' ? 'ollama' : 'claude',
          ...(!connectorRead &&
            helper.envOverride && {
              waitForQuotaRecovery: (): Promise<never> =>
                Promise.reject(new HelperQuotaError({})),
            }),
          repoPath: helper.cwd,
          model: helper.model,
          systemPrompt: helper.systemPrompt,
          userMessage: helper.userMessage,
          schema: helper.schema,
          maxTurns: helper.maxTurns,
          localMemoryEnabled: helper.localMemoryEnabled,
          ...(isThinkingLevel(helper.thinkingLevel) && {
            thinkingLevel: helper.thinkingLevel,
          }),
          ...(helper.workspaceId !== undefined && {
            workspaceId: helper.workspaceId,
          }),
          ...(routeEnv && { claudeEnvOverride: { ...routeEnv } }),
          ...(helper.freshSession === true && { ephemeralSession: true }),
          omitEnv: isDaemonHelperOmittedEnv,
          ...(!plainSettings && {
            restrictSettings: serviceLoginSettings,
          }),
          ...(spawning && {
            spawnClaudeCodeProcess: (options: SpawnOptions): SpawnedProcess =>
              spawnDaemonHelperClaude(spawning, options, spawnOverride),
          }),
          claudeModAdmission: isolatedHelperClaudeModAdmission(helper.cwd),
          ...(connectorRead
            ? {
                connectorRead: {
                  tool: connectorRead.tool,
                  disallowedTools: [...connectorRead.disallowedTools],
                  onEvent: onEvent ?? ((): void => undefined),
                },
              }
            : {
                tools: [],
                allowedTools: [],
                settingSources: [],
                strictMcpConfig: true,
              }),
          abortController,
          isResult: (value): value is unknown => {
            if (value !== undefined && candidates.length < 4)
              candidates.push(value);
            return false;
          },
        });
        return { candidates, usage: usageOf(usage) };
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
    usageOf: (error) => usageOf(getStructuredHelperQueryErrorUsage(error)),
    connectorReadUnavailableOf: connectorReadUnavailableStatusOf,
  };
}

async function userSettingsRouteEnv(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<Record<string, string> | undefined> {
  const configured = environment.CLAUDE_CONFIG_DIR;
  const configDir =
    configured && isAbsolute(configured)
      ? configured
      : join(environment.HOME ?? homedir(), '.claude');
  const { readClaudeUserSettingsRouteEnv } =
    await import('../../claude/claude-settings');
  const env = await readClaudeUserSettingsRouteEnv(configDir);
  return Object.keys(env).length > 0 ? env : undefined;
}

const spawnClaudeChild: DaemonHelperClaudeSpawn = (command, args, options) =>
  spawnChild(command, [...args], {
    ...options,
    stdio: ['pipe', 'pipe', 'ignore'],
  });

function spawnDaemonHelperClaude(
  spawning: DaemonHelperClaudeSpawning,
  options: SpawnOptions,
  override: Readonly<Record<string, string>> | undefined,
): SpawnedProcess {
  const env = daemonHelperClaudeChildEnv({
    requested: options.env,
    environment: spawning.environment,
    override,
    ambient: Object.keys(process.env),
    os: spawning.os,
  });
  const child = (spawning.spawn ?? spawnClaudeChild)(
    options.command,
    options.args,
    {
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      env,
      ...(options.signal && { signal: options.signal }),
      killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  child.on('error', () => undefined);
  spawning.track(child);
  return child;
}

export function restrictCodexHelperRuntime(
  runtime: CodexRuntimeService,
): CodexRuntimeService {
  const restricted = (
    profile: CodexSpawnProfileRequest | undefined,
  ): CodexSpawnProfileRequest => ({
    ...profile,
    environmentPolicy: 'restricted',
    includeCanopySecrets: false,
  });
  const refused = (): never => {
    throw new Error(
      'A report-only Codex helper runtime serves only config reads and helper threads.',
    );
  };
  const admin: CodexRuntimeAdmin = {
    request: (method, params, profile, options) =>
      runtime.admin().request(method, params, restricted(profile), options),
    onAccountUpdated: refused,
    onRateLimitsUpdated: refused,
    updateIdleTimeoutMinutes: refused,
    suspendIdleWorkersForMemoryPressure: refused,
    suspendWorkersForExternalAuthChange: refused,
    getResourceSnapshots: refused,
  };
  return {
    beginAuthentication: refused,
    startThread: (request) =>
      runtime.startThread({ ...request, profile: restricted(request.profile) }),
    resumeThread: refused,
    forkThread: refused,
    materializeThread: refused,
    runEphemeralTurn: refused,
    attachInteractiveClient: refused,
    registerStdioMcpRoute: refused,
    revokeStdioMcpRoutes: refused,
    revokeStdioMcpRoute: refused,
    admin: () => admin,
    getBundledModelCatalog: refused,
    getAccountModelCatalog: refused,
    getCanonicalState: refused,
    shutdown: () => runtime.shutdown(),
  };
}

export function createCodexHelperHarness(
  runtime: () => CodexRuntimeService = acquireDaemonAgentHostCodexRuntime,
  thinkingLevels?: (model: string) => readonly ThinkingLevel[] | undefined,
): DaemonAgentHelperHarness {
  return {
    async run({ helper, signal }) {
      const leased = helper.codexConfig?.model_provider !== undefined;
      const { value, usage } = await runCodexStructuredHelperQuery({
        runtime: runtime(),
        cwd: helper.cwd,
        model: helper.model,
        systemPrompt: helper.systemPrompt,
        userMessage: helper.userMessage,
        schema: helper.schema,
        localMemoryEnabled: helper.localMemoryEnabled,
        ...(isThinkingLevel(helper.thinkingLevel) && {
          thinkingLevel: helper.thinkingLevel,
          supportedThinkingLevels: thinkingLevels?.(helper.model),
        }),
        ...(helper.codexConfig && { codexConfig: helper.codexConfig }),
        ...(!leased && { signedInAccount: await ownCodexSignIn() }),
        ...(helper.codexSpeed && { speed: helper.codexSpeed }),
        ...(helper.retryMalformedOutput === true && {
          structuredOutputAttempts: CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS,
        }),
        signal,
      });
      return {
        candidates: value === undefined ? [] : [value],
        usage: usageOf(usage),
      };
    },
    usageOf: (error) => usageOf(getStructuredHelperQueryErrorUsage(error)),
  };
}

export function createDaemonHelperHarness(
  runners: {
    readonly claude?: DaemonAgentHelperHarness;
    readonly codex?: DaemonAgentHelperHarness;
  } = {
    claude: createClaudeHelperHarness(),
    codex: createCodexHelperHarness(),
  },
): DaemonAgentHelperHarness {
  const runnerFor = (
    provider: 'claude' | 'ollama' | 'codex',
  ): DaemonAgentHelperHarness | undefined =>
    provider === 'codex' ? runners.codex : runners.claude;
  return {
    run(input) {
      const runner = runnerFor(input.helper.provider);
      if (!runner)
        return Promise.reject(new Error('No helper runner for this provider.'));
      return runner.run(input);
    },
    usageOf: (error) => usageOf(getStructuredHelperQueryErrorUsage(error)),
    connectorReadUnavailableOf: connectorReadUnavailableStatusOf,
  };
}
