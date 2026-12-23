import {
  spawn as spawnChild,
  type ChildProcessByStdio,
} from 'node:child_process';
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
import { isThinkingLevel } from '@canopy/protocol/thinking';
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
import { serviceLoginSettings } from './plugin-free-session';
import type { DaemonAgentHelperHarness } from './server';

/*
 * The agent host's structured helper runner (CAN-9909 B2): the daemon's
 * helpers run here, in the agent host process, never in the core daemon,
 * which reaches no provider SDK. It runs the Claude structured query
 * (Claude and Ollama routes) and, from B2c, the report-only Codex query
 * on this host's own Codex runtime (Codex routes).
 *
 * The posture is report-only and fail-closed for the daemon: no built-in
 * tools, no MCP server beyond the (empty) set passed, and no user, project
 * or local Claude settings, since the daemon has no Mod admission host to
 * check the plugins and hooks those settings would load.
 *
 * The query, and the Claude SDK under it, load on the first helper run: a
 * host that only reaps or runs turns never evaluates the SDK.
 */

/**
 * Whether the helper child never receives a variable, wherever it comes from
 * (the agent host's env or the route's override). Shared with Electron
 * main's isolated helpers (isolated-helper-launch.ts).
 */
export const isDaemonHelperOmittedEnv = isIsolatedHelperOmittedEnv;

/** How a helper's Claude CLI starts: `child_process.spawn`'s shape. */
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

/**
 * How a host served inside the core daemon (CAN-9909 8a-H) starts a
 * helper's Claude CLI. There the process env is the daemon's own, so the
 * child env is rebuilt from the filtered agent env (see
 * {@link daemonHelperClaudeChildEnv}).
 */
export interface DaemonHelperClaudeSpawning {
  /** The filtered agent env: the only source of values the daemon also has. */
  readonly environment: Readonly<Record<string, string>>;
  readonly os: 'darwin' | 'linux' | 'win32';
  /** Each CLI child, so the host's teardown can stop one still running. */
  readonly track: (
    child: ChildProcessByStdio<Writable, Readable, null>,
  ) => void;
  /** Tests only; `child_process.spawn` by default. */
  readonly spawn?: DaemonHelperClaudeSpawn;
}

/**
 * The Claude CLI's env for a helper run inside the core daemon (CAN-9909
 * 8a-H): the one choke point between the daemon's own env and the child.
 * The query builds `requested` from the process env, which in the daemon
 * holds whatever the daemon was started with. The child gets the filtered
 * agent env, as the agent host process had it, then the query's names: a
 * name the daemon's env also
 * has (`ambient`) is kept only from the filtered agent env, the route's
 * `override`, or as PATH (the query's bundled-bin PATH); every other name
 * the daemon has is dropped. Names the daemon does not have were added by
 * the query or the SDK (its entry point, local-only opt-outs) and are kept.
 * The omitted names never pass. On win32 names compare case-insensitively
 * and the later of two spellings wins, as the query's own PATH does.
 */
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
  // The filtered agent env is the base, as it was the agent host process's
  // own env; the query's names are folded over it.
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

/**
 * The Claude helper runner. A host served inside the core daemon passes
 * `spawning`, so the CLI starts through {@link daemonHelperClaudeChildEnv}
 * and is killed (SIGKILL) when the SDK's forwarded signal aborts; a separate
 * agent host process, whose own env is already the filtered one, passes
 * nothing.
 *
 * Only a run known to be in `desktop` custody keeps the plain settings: under
 * `daemon` custody, or when `custody` is missing, it gets those of a
 * service-owned chat turn (CAN-10760). It needs no tool or slash command
 * check: no agent-starting tool is offered, and every caller opens the prompt
 * with its own fixed text.
 */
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
      // Every value the provider answers with, in the order the query tries
      // them; the daemon applies the caller's predicate.
      const candidates: unknown[] = [];
      const connectorRead = helper.connectorRead;
      // Preserve CONNECTOR_READ_ENV even if the daemon's own ambient env
      // happens to set those names.
      const spawnOverride = connectorRead
        ? CONNECTOR_READ_ENV
        : helper.envOverride;
      try {
        const { runClaudeStructuredHelperQuery } =
          await import('../../lib/claude-structured-helper-query');
        const { usage } = await runClaudeStructuredHelperQuery({
          // The dispatching harness sends only Claude and Ollama helpers here.
          provider: helper.provider === 'ollama' ? 'ollama' : 'claude',
          // Only a classified quota failure may request an owner wait. The
          // transient retry helper attaches cumulative usage to this error.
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
          ...(helper.envOverride && {
            claudeEnvOverride: { ...helper.envOverride },
          }),
          ...(helper.freshSession === true && { ephemeralSession: true }),
          omitEnv: isDaemonHelperOmittedEnv,
          ...(custody !== 'desktop' && {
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
    // Names only: no value of the daemon's own env is read here.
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
      // The SDK aborts its signal only after its own graceful stop.
      killSignal: 'SIGKILL',
      // A CLI's stderr can quote the route's request; nothing reads it.
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  // A child spawned with a signal emits `error` when it aborts. The SDK
  // listens too; this one keeps an unheard abort from throwing in the daemon.
  child.on('error', () => undefined);
  spawning.track(child);
  return child;
}

/**
 * The Codex runtime a host served inside the core daemon hands its Codex
 * helpers (CAN-9909 8a-H): every app-server it starts for them runs on the
 * restricted spawn profile, whose env is a fixed allowlist (locale, temp,
 * home) and never the daemon's own env or managed secrets. It serves the
 * config read and the ephemeral thread a report-only helper needs, and
 * refuses everything else.
 */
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
    admin: () => admin,
    getBundledModelCatalog: refused,
    getAccountModelCatalog: refused,
    getCanonicalState: refused,
    shutdown: () => runtime.shutdown(),
  };
}

/**
 * The Codex helper runner (CAN-9909 B2c): one report-only ephemeral thread
 * on this host's Codex runtime. The route's provider block goes into that
 * thread's config only; a failed turn's error carries a fixed message and
 * usage, and the host replies with neither, so no provider text or route
 * credential reaches the daemon.
 */
export function createCodexHelperHarness(
  runtime: () => CodexRuntimeService = acquireDaemonAgentHostCodexRuntime,
): DaemonAgentHelperHarness {
  return {
    async run({ helper, signal }) {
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
        }),
        ...(helper.codexConfig && { codexConfig: helper.codexConfig }),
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

/** The agent host's helper harness: one runner per helper provider. */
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
