import { claudeFolderInMovedHome } from '@canopy/core-platform/claude-place';
import type { DaemonClaudeTurnCodeGraph } from './agent-claude-code-graph';
import { spawn as spawnChild } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import type { WindowsStdioPort } from '@canopy/core-platform/execution-host/windows-stdio';
import { resolveWindowsGitBash } from '@canopy/core-platform/windows-shells';
import type {
  AgentSessionHostPort,
  ChatTurnFrameSink,
} from '@canopy/core-runtime/node/agent/session';
import type { ClaudeRuntimeHostPort } from '@canopy/desktop-shared/node/agent/providers/claude/ports';
import type {
  ClaudeSessionHostBillingPort,
  ClaudeSessionHostObservabilityPort,
  ClaudeSessionHostPort,
  ClaudeSessionHostProcessPort,
  ClaudeSessionHostToolsPort,
  ClaudeSessionHostWorkspacePort,
  ClaudeSkillUsageTracker,
} from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { normalizeInvocationToken } from '@canopy/execution-engine/lib/invocation-prefix-normalizer';
import type { AgentHostClaudeLaunchReaders } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-launch-readers';
import type { ClaudeTurnRouting } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-turn-routing';
import type { PluginFreeSessionIsolation } from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { AgentChildProcess } from '@canopy/core-runtime/node/agent/process-pid-files';
import {
  CLAUDE_STOP_GRACE_MS,
  recordClaudeTurnProcess,
} from './agent-process-records';
import type { DaemonClaudeHostRecords } from './agent-claude-turn-records';
import {
  daemonAmbientModeChanged,
  openDaemonAmbientSecretEnv,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import {
  proxiesWithoutSignIn,
  withOwnNetwork,
  withProjectEnvironment,
} from './agent-turn-environment';
import type { ClaudeLeasedRoute } from './agent-claude-turn-lease';
import type { DaemonTurnLedgerTools } from './canopy-turn-tools';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
  type PreferencesData,
} from '@canopy/desktop-shared/types';

export const DAEMON_CLAUDE_HOST_PORT_REFUSED =
  'daemon_claude_host_port_refused';

export class DaemonClaudeHostPortRefusedError extends Error {
  readonly code = DAEMON_CLAUDE_HOST_PORT_REFUSED;
  constructor(readonly member: string) {
    super(`Claude turns run in the background can't use ${member}.`);
    this.name = 'DaemonClaudeHostPortRefusedError';
  }
}

type ClaudeProcess = ReturnType<
  ClaudeSessionHostProcessPort['spawnClaudeCodeProcessOffMain']
> &
  EventEmitter;

class WindowsClaudeChild extends EventEmitter {
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
}

export function spawnWindowsClaudeProcess(
  port: WindowsStdioPort | undefined,
  options: Parameters<
    ClaudeSessionHostProcessPort['spawnClaudeCodeProcessOffMain']
  >[0],
  stopped?: () => boolean,
): ClaudeProcess & AgentChildProcess & { readonly pid: number } {
  const refused = (): Error =>
    new DaemonClaudeHostPortRefusedError('process.ownedTree');
  const { command, args, cwd, signal } = options;
  if (!port || !cwd || signal?.aborted) throw refused();
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env))
    if (value !== undefined) environment[key] = value;
  let tree: ReturnType<WindowsStdioPort['launch']>;
  try {
    tree = port.launch({
      executable: command,
      argv: [command, ...args],
      cwd,
      environment,
      stdin: true,
    });
  } catch {
    throw refused();
  }

  const child = new WindowsClaudeChild();
  child.on('error', () => undefined);
  let exited = false;
  let resumed = false;
  let connected = 0;
  let ending: Promise<void> | undefined;
  const pipes: Duplex[] = [];
  const stop = (): Promise<void> => (ending ??= tree.stop());
  const kill = (): boolean => {
    if (child.killed || exited) return false;
    child.killed = true;
    if (!resumed) for (const pipe of pipes) pipe.destroy();
    void stop().catch(() => finish(null, 'SIGKILL', true));
    return true;
  };
  const fail = (): void => {
    if (kill()) child.emit('error', refused());
  };
  const open = (path: string, input: boolean): Duplex => {
    const pipe = port.connect(path, input);
    pipes.push(pipe);
    pipe.on('error', fail);
    pipe.once('connect', () => {
      if (++connected !== 3 || child.killed) return;
      if (stopped?.() || signal?.aborted) return fail();
      try {
        tree.resume();
        resumed = true;
      } catch {
        return fail();
      }
      child.emit('spawn');
    });
    return pipe;
  };
  let stdin: Duplex;
  let stdout: Duplex;
  try {
    if (!tree.pipes.stdin) throw refused();
    stdin = open(tree.pipes.stdin, true);
    stdout = open(tree.pipes.stdout, false);
    open(tree.pipes.stderr, false).resume();
  } catch {
    for (const pipe of pipes) pipe.destroy();
    void stop().catch(() => undefined);
    throw refused();
  }
  signal?.addEventListener('abort', kill, { once: true });
  function finish(
    code: number | null,
    termination: NodeJS.Signals | null,
    failed = false,
  ): void {
    if (exited) return;
    exited = true;
    signal?.removeEventListener('abort', kill);
    child.exitCode = code;
    child.signalCode = termination;
    stdin.destroy();
    if (failed) {
      for (const pipe of pipes) pipe.destroy();
      child.emit('error', refused());
    }
    child.emit('exit', code, termination);
  }
  void tree.exited
    .then(async (result) => {
      await stop();
      finish(result.code, result.signal === null ? null : 'SIGKILL');
    })
    .catch(async () => {
      await stop().catch(() => undefined);
      finish(null, 'SIGKILL', true);
    });
  return Object.assign(child, {
    stdin,
    stdout,
    pid: tree.pid,
    spawnfile: command,
    kill,
  });
}

export interface DaemonClaudeHostTurn {
  readonly codeGraph?: DaemonClaudeTurnCodeGraph;
  readonly routing: ClaudeTurnRouting;
  readonly owner: WorkOwner | undefined;
  readonly nativeAuthenticated: boolean;
  readonly modelPermitted: boolean;
  readonly localMemoryEnabled: boolean;
  readonly records?: DaemonClaudeHostRecords;
  readonly readInventory?: () => ReturnType<
    ClaudeSessionHostToolsPort['loadCachedInventory']
  >;
  readonly botModeToolRefusal: ClaudeSessionHostToolsPort['botModeToolRefusal'];
  readonly routeEnv?: Readonly<Record<string, string>>;
  readonly projectEnv?: Readonly<Record<string, string>>;
  readonly leasedRoute?: ClaudeLeasedRoute;
  readonly ledger?: DaemonTurnLedgerTools;
  readonly withoutSecrets?: true;
  readonly withoutProxySignIn?: true;
}

export interface DaemonClaudeHostPortsOptions {
  readonly dataDir: string;
  readonly log: {
    warn(message: string, context?: unknown): void;
    error(message: string, error: unknown): void;
  };
  readonly readers: AgentHostClaudeLaunchReaders;
  readonly isolation: PluginFreeSessionIsolation;
  readonly turnFrames: ChatTurnFrameSink;
  readonly turn: () => DaemonClaudeHostTurn | undefined;
  readonly ambientSecretDenyRules: () => string[];
  readonly secrets?: () => DaemonTurnSecrets | undefined;
  readonly ambientSecretEnv?: () => Readonly<Record<string, string>>;
  readonly readPreferences: () => Promise<PreferencesData>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly mcpHttpProxy?: ClaudeMcpHttpProxyService;
  readonly windowsStdio?: WindowsStdioPort;
  readonly spawn?: typeof spawnChild;
  readonly platform?: NodeJS.Platform;
  readonly stopped?: () => boolean;
  readonly onProcess?: (exited: Promise<void>) => void;
}

export type ClaudeMcpHttpProxyService = ReturnType<
  ClaudeSessionHostToolsPort['getMcpHttpProxyService']
>;

export interface DaemonClaudeHostPorts {
  readonly runtime: ClaudeRuntimeHostPort;
  readonly session: AgentSessionHostPort;
}

const PROBED_KEYS = new Set([
  'then',
  'toJSON',
  'asymmetricMatch',
  '$$typeof',
  'nodeType',
]);

function refuser(member: string): () => never {
  const refuse = (): never => {
    throw new DaemonClaudeHostPortRefusedError(member);
  };
  return new Proxy(refuse, {
    get(target, key) {
      if (
        typeof key === 'symbol' ||
        PROBED_KEYS.has(key) ||
        key in Function.prototype
      ) {
        const value: unknown = Reflect.get(target, key);
        return value;
      }
      throw new DaemonClaudeHostPortRefusedError(`${member}.${key}`);
    },
  });
}

export function narrow<T extends object>(
  port: string,
  answered: Partial<T>,
): T {
  return new Proxy(Object.freeze({ ...answered }), {
    get(target, key) {
      if (
        typeof key === 'symbol' ||
        PROBED_KEYS.has(key) ||
        Object.prototype.hasOwnProperty.call(target, key) ||
        key in Object.prototype
      ) {
        const value: unknown = Reflect.get(target, key);
        return value;
      }
      return refuser(`${port}.${key}`);
    },
    has: (target, key) =>
      Object.prototype.hasOwnProperty.call(target, key) ||
      key in Object.prototype,
  }) as T;
}

function droppedEventSummary(drop: unknown): Record<string, unknown> {
  if (!isRecord(drop)) return {};
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' ? value.slice(0, 200) : undefined;
  const data = isRecord(drop.data) ? drop.data : undefined;
  return {
    gate: text(drop.gate),
    reason: text(drop.reason),
    providerType: text(drop.providerType),
    chatId: text(drop.chatId),
    eventType: text(data?.type),
    eventSubtype: text(data?.subtype),
  };
}

function silent<T extends object>(): T {
  const noop = (): undefined => undefined;
  return new Proxy(Object.freeze({}), {
    get: (_target, key) =>
      typeof key === 'symbol' || key === 'then' ? undefined : noop,
  }) as T;
}

const NO_CODE_GRAPH = narrow<ClaudeSessionHostWorkspacePort['codeGraph']>(
  'workspace.codeGraph',
  {
    steeringContext: '',
    steerToolUse: () => Promise.resolve(undefined),
    isBuildToolName: () => false,
    isPostToolUse: () => false,
    isToolName: () => false,
    loadConfiguredSourceExtensions: () => Promise.resolve([]),
  },
);

const noSkillUsage: ClaudeSkillUsageTracker = Object.freeze({
  startTurn: (id: string) => ({ id, eligible: false, used: new Set<string>() }),
  currentTurn: () => undefined,
  endTurn: () => undefined,
  observeInvocation: () => undefined,
  observeEntry: () => undefined,
  claimToolCall: () => undefined,
  dispose: () => undefined,
});

const stoppingClaudes = new Set<() => void>();
const killStoppingClaudes = (): void => {
  for (const killNow of stoppingClaudes) killNow();
};

function killOnDaemonExit(killNow: () => void): () => void {
  if (stoppingClaudes.size === 0) process.on('exit', killStoppingClaudes);
  stoppingClaudes.add(killNow);
  return () => {
    if (stoppingClaudes.delete(killNow) && stoppingClaudes.size === 0)
      process.off('exit', killStoppingClaudes);
  };
}

export interface ClaudeCliSpawnOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: typeof spawnChild;
  readonly windowsStdio?: WindowsStdioPort;
  readonly stopped?: () => boolean;
}

export function spawnClaudeCli(
  spawnOptions: Parameters<
    ClaudeSessionHostProcessPort['spawnClaudeCodeProcessOffMain']
  >[0],
  options: ClaudeCliSpawnOptions = {},
): ClaudeProcess & { readonly pid?: number | undefined } {
  if ((options.platform ?? process.platform) === 'win32') {
    const child = spawnWindowsClaudeProcess(
      options.windowsStdio,
      spawnOptions,
      options.stopped,
    );
    recordClaudeTurnProcess(child, spawnOptions.cwd);
    return child;
  }
  const child = (options.spawn ?? spawnChild)(
    spawnOptions.command,
    spawnOptions.args,
    {
      ...(spawnOptions.cwd !== undefined && { cwd: spawnOptions.cwd }),
      env: { ...spawnOptions.env },
      detached: true,
      killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  child.on('error', () => undefined);
  const killOne = child.kill.bind(child);
  let reaped = false;
  const killGroup = (signal?: NodeJS.Signals | number): boolean => {
    if (child.pid === undefined || reaped) return killOne(signal);
    try {
      process.kill(-child.pid, signal ?? 'SIGTERM');
      return true;
    } catch {
      return killOne(signal);
    }
  };
  child.kill = killGroup;
  const killNow = (): void => {
    killGroup('SIGKILL');
  };
  let endGrace: (() => void) | undefined;
  const { signal } = spawnOptions;
  if (signal) {
    const onAbort = (): void => {
      if (child.pid === undefined || reaped) return;
      killGroup('SIGTERM');
      const timer = setTimeout(killNow, CLAUDE_STOP_GRACE_MS);
      const forget = killOnDaemonExit(killNow);
      endGrace = (): void => {
        clearTimeout(timer);
        forget();
      };
    };
    if (signal.aborted) killNow();
    else signal.addEventListener('abort', onAbort, { once: true });
    child.once('close', () => signal.removeEventListener('abort', onAbort));
  }
  child.once('exit', () => {
    endGrace?.();
    killNow();
    reaped = true;
  });
  recordClaudeTurnProcess(child, spawnOptions.cwd);
  return child;
}

export function createDaemonAgentSessionHostPort({
  log,
  turnFrames,
  readPreferences,
}: Pick<
  DaemonClaudeHostPortsOptions,
  'log' | 'turnFrames' | 'readPreferences'
>): AgentSessionHostPort {
  return narrow<AgentSessionHostPort>('AgentSessionHostPort', {
    turnFrames,
    logging: Object.freeze({
      warn: (message: string, context?: unknown) => log.warn(message, context),
      error: (message: string, error: unknown) => log.error(message, error),
    }),
    getExecutionObservabilityIngest: () => silent(),
    rejectAllForSession: () => undefined,
    setAppliedApprovalReader: () => undefined,
    readPreferencesFile: () => readPreferences(),
    readPreferencesFileDetailed: async () => ({
      authority: 'ok' as const,
      preferences: await readPreferences(),
    }),
    subscribeAiCreditsRoutingModeChanges: () => (): void => undefined,
    subscribePluginDefaultsRevision: () => (): void => undefined,
    backgroundAndQueue: narrow<AgentSessionHostPort['backgroundAndQueue']>(
      'backgroundAndQueue',
      {
        flushAndStopOutputPollingForSession: () => Promise.resolve(),
        flushTelemetryWorktreeNow: () => Promise.resolve(),
        emitSessionEndedBackgroundTaskNotification: () => undefined,
        noteInterruptedBotChats: undefined,
      },
    ),
  });
}

export function createDaemonClaudeHostPorts(
  options: DaemonClaudeHostPortsOptions,
): DaemonClaudeHostPorts {
  const { log, readers, isolation } = options;
  const current = (member: string): DaemonClaudeHostTurn => {
    const turn = options.turn();
    if (!turn) throw new DaemonClaudeHostPortRefusedError(member);
    return turn;
  };
  const isClaudeNative = (provider: string, member: string): Promise<boolean> =>
    Promise.resolve(
      provider === 'claude' && current(member).nativeAuthenticated,
    );

  const billing = narrow<ClaudeSessionHostBillingPort>('billing', {
    resolveAiCreditsRoutingDecision: (routing, provider, checkAuth, override) =>
      current(
        'resolveAiCreditsRoutingDecision',
      ).routing.billing.resolveAiCreditsRoutingDecision(
        routing,
        provider,
        checkAuth,
        override,
      ),
    getAiCreditsRoutingContext: () =>
      current(
        'getAiCreditsRoutingContext',
      ).routing.billing.getAiCreditsRoutingContext(),
    hasUserSuppliedProviderCredential: (provider) =>
      current(
        'hasUserSuppliedProviderCredential',
      ).routing.billing.hasUserSuppliedProviderCredential(provider),
    routingAttemptOf: (decision) =>
      decision.kind === 'route' ? decision.attempt : null,
    isAiCreditsChosenOverAccountProxy: () => true,
    emitAiCreditsRoutingStatus: (
      emit,
      provider,
      active,
      accountProxyRouted,
    ) => {
      const leased = options.turn()?.leasedRoute;
      return emit({
        type: AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
        active: active || leased === 'ai_credits' || leased === 'model_gateway',
        ...(accountProxyRouted || leased === 'account_proxy'
          ? { accountProxyRouted: true }
          : {}),
        provider,
      });
    },
    checkModelGatewayRoute: () =>
      Promise.resolve(
        current('checkModelGatewayRoute').modelPermitted
          ? { ok: true as const, orgRoute: false }
          : {
              ok: false as const,
              message: 'This model is not permitted for this chat.',
            },
      ),
    captureSessionWorkOwner: () => undefined,
    resolveSessionWorkOwner: () =>
      Promise.resolve(current('resolveSessionWorkOwner').owner),
    isProviderNativelyAuthenticated: (provider) =>
      isClaudeNative(provider, 'isProviderNativelyAuthenticated'),
    isProviderNativelyAuthenticatedForRouting: (provider) =>
      isClaudeNative(provider, 'isProviderNativelyAuthenticatedForRouting'),
    isProviderNativelyAuthenticatedBeforeRefusal: (provider) =>
      isClaudeNative(provider, 'isProviderNativelyAuthenticatedBeforeRefusal'),
  });

  const observability = narrow<ClaudeSessionHostObservabilityPort>(
    'observability',
    {
      logError: (message, error) => log.error(message, error),
      recordChatEventDropped: (drop) =>
        log.warn('[claude-host] chat event dropped', droppedEventSummary(drop)),
      buildAccountProxyUsageLimitedEntry: () => null,
      classifyAccountChangeResume: () => null,
      noteChatSessionEvent: () => null,
      getAttentionTracker: () => silent(),
      getExecutionObservabilityIngest: () => silent(),
      claudeContextEndTokens: (usage) =>
        options.turn()?.records?.claudeContextEndTokens(usage),
      captureClaudeContextSnapshot: (capture) => {
        const records = options.turn()?.records;
        if (records) records.captureClaudeContextSnapshot(capture);
        else capture.summary.catch(() => undefined);
      },
    },
  );

  const tools = narrow<ClaudeSessionHostToolsPort>('tools', {
    resolvePlugins: () => isolation.tools.resolvePlugins(),
    resolveEffectiveChatPluginContext: () =>
      isolation.tools
        .resolveEffectiveChatPluginContext()
        .then(({ selections }) => ({
          selections: {
            collectionIds: [...selections.collectionIds],
            pluginRefs: [...selections.pluginRefs],
            skillRefs: [...selections.skillRefs],
          },
        })),
    loadCachedInventory: () =>
      options.turn()?.readInventory?.() ??
      isolation.tools.loadCachedInventory(),
    normalizeInvocationToken: (text, entries) =>
      normalizeInvocationToken(text, entries),
    createSkillUsageTracker: (chat) =>
      options.turn()?.records?.createSkillUsageTracker(chat) ?? noSkillUsage,
    getMcpHttpProxyService: () =>
      options.mcpHttpProxy ??
      narrow<ClaudeMcpHttpProxyService>('mcpHttpProxy', {
        unregisterRoutesForSession: () => undefined,
        unregisterCanopyWorktreeSessionRoute: () => undefined,
      }),
    rejectAllPendingMcpRequestsForSession: () => undefined,
    mayExposeLedgerTools: () => options.turn()?.ledger?.mayExpose() === true,
    openLedgerChatTools: ({ readSettings }) =>
      options.turn()?.ledger?.open({ readSettings }) ?? Promise.resolve(null),
    managedDelegationEnabled: () => false,
    botModeToolRefusal: (chat, toolName, toolInput) =>
      current('botModeToolRefusal').botModeToolRefusal(
        chat,
        toolName,
        toolInput,
      ),
  });

  const codeGraph = (): ClaudeSessionHostWorkspacePort['codeGraph'] =>
    options.turn()?.codeGraph?.steering ?? NO_CODE_GRAPH;
  const turnCodeGraph: ClaudeSessionHostWorkspacePort['codeGraph'] =
    Object.freeze({
      get steeringContext(): string {
        return codeGraph().steeringContext;
      },
      steerToolUse: (...args) => codeGraph().steerToolUse(...args),
      isBuildToolName: (name) => codeGraph().isBuildToolName(name),
      isPostToolUse: (...args) => codeGraph().isPostToolUse(...args),
      isToolName: (name) => codeGraph().isToolName(name),
      loadConfiguredSourceExtensions: (scope) =>
        codeGraph().loadConfiguredSourceExtensions(scope),
      beginToolCall: (...args) => codeGraph().beginToolCall(...args),
      readToolAnswer: (response) => codeGraph().readToolAnswer(response),
      recordOrientation: (...args) => codeGraph().recordOrientation(...args),
    });
  const workspace = narrow<ClaudeSessionHostWorkspacePort>('workspace', {
    isCodeGraphAvailableForWorkspace: () =>
      options.turn()?.codeGraph !== undefined,
    buildCodeGraphAvailabilityPrompt: (_projectId, _worktreeId, offered) =>
      offered?.toolsAdvertised === false
        ? undefined
        : options.turn()?.codeGraph?.prompt,
    codeGraph: turnCodeGraph,
    bindInMemoryAttachments: (_binding, _turnId, refs) => {
      if (Array.isArray(refs) && refs.length > 0)
        throw new DaemonClaudeHostPortRefusedError(
          'workspace.bindInMemoryAttachments',
        );
    },
    readLatestPreferencesFile: () => options.readPreferences(),
    readLocalMemoryEnabledPreference: () =>
      Promise.resolve(
        current('readLocalMemoryEnabledPreference').localMemoryEnabled,
      ),
    openClaudeAmbientSecretEnv: (input) => {
      const secrets = options.turn()?.withoutSecrets
        ? undefined
        : options.secrets?.();
      const inheritedEnvFile = options.turn()?.projectEnv?.CLAUDE_ENV_FILE;
      return secrets
        ? openDaemonAmbientSecretEnv(secrets, {
            ...input,
            ...(inheritedEnvFile && { inheritedEnvFile }),
          })
        : Promise.resolve(null);
    },
    secretFileReadRedirect: (filePath, cwd) =>
      options.secrets?.()?.guard.readRedirect(filePath, cwd) ??
      Promise.resolve(null),
    ambientSecretModeChanged: (chat) => {
      const secrets = options.secrets?.();
      return secrets
        ? daemonAmbientModeChanged(secrets, chat)
        : Promise.resolve();
    },
    ambientSecretDenyRules: () => options.ambientSecretDenyRules(),
    addSessionSlashCommands: () => Promise.resolve(),
  });

  const refuseIfStopped = (): void => {
    if (options.stopped?.())
      throw new DaemonClaudeHostPortRefusedError('process.stopped');
  };
  const hostProcess = narrow<ClaudeSessionHostProcessPort>('process', {
    spawnClaudeCodeProcessOffMain: (spawnOptions, owner) => {
      refuseIfStopped();
      const windows = (options.platform ?? process.platform) === 'win32';
      const env: NodeJS.ProcessEnv = {
        ...withProjectEnvironment(
          spawnOptions.env,
          withOwnNetwork(
            options.hostEnv ?? process.env,
            options.turn()?.projectEnv,
          ),
          windows,
        ),
        ...options.turn()?.routeEnv,
        ...options.ambientSecretEnv?.(),
      };
      if (options.turn()?.withoutProxySignIn)
        Object.assign(env, proxiesWithoutSignIn(env));
      if (windows && !env.CLAUDE_CODE_GIT_BASH_PATH) {
        const gitBash = resolveWindowsGitBash(options.hostEnv ?? process.env);
        if (gitBash) env.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
      }
      const startedAt = Date.now();
      refuseIfStopped();
      const child = spawnClaudeCli(
        { ...spawnOptions, env },
        {
          ...(options.platform && { platform: options.platform }),
          ...(options.spawn && { spawn: options.spawn }),
          ...(options.windowsStdio && { windowsStdio: options.windowsStdio }),
          ...(options.stopped && { stopped: options.stopped }),
        },
      );
      const events: EventEmitter = child;
      if (child.pid !== undefined)
        options.onProcess?.(
          new Promise((resolve) => events.once('exit', () => resolve())),
        );
      events.once('spawn', () => {
        if (child.pid !== undefined)
          owner?.recordDiagnostic({
            kind: 'claude_process_started',
            pid: child.pid,
          });
      });
      events.once(
        'exit',
        (exitCode: number | null, signal: NodeJS.Signals | null) => {
          owner?.recordDiagnostic(
            child.pid === undefined
              ? {
                  kind: 'claude_process_untracked',
                  uptimeMs: Date.now() - startedAt,
                }
              : {
                  kind: 'claude_process_exited',
                  pid: child.pid,
                  exitCode,
                  signal,
                  uptimeMs: Date.now() - startedAt,
                },
          );
        },
      );
      return child;
    },
    createE2eClaudeQueryWithPrelude: (input) => input.createQuery(input.prompt),
    withholdClaudeProcessStdoutCreditUntil: () => undefined,
    recordHostedClaudeProcessDiagnostic: () => undefined,
    admitClaudeSessionMods: () => isolation.process.admitClaudeSessionMods(),
  });

  const session: ClaudeSessionHostPort = Object.freeze({
    billing,
    observability,
    tools,
    workspace,
    process: hostProcess,
  });

  const namedFolder = (): string | undefined => {
    const env = options.turn()?.projectEnv ?? {};
    return env.CLAUDE_CONFIG_DIR ?? claudeFolderInMovedHome(env);
  };
  const runtime = narrow<ClaudeRuntimeHostPort>('ClaudeRuntimeHostPort', {
    isFeatureFlagEnabled: (key) =>
      options.turn()?.routing.isFeatureFlagEnabled(key) ?? false,
    readPreferencesFileDetailed: async () => ({
      authority: 'ok' as const,
      preferences: await options.readPreferences(),
    }),
    logWarn: (message, context) => log.warn(message, context),
    getDataDir: () => options.dataDir,
    resolveAmbientClaudePluginIds: readers.resolveAmbientClaudePluginIds,
    readClaudeEnabledPlugins: readers.readClaudeEnabledPlugins,
    getClaudeCodeProjectsDir: (configDir = namedFolder(), cwd) =>
      readers.getClaudeCodeProjectsDir(configDir, cwd),
    claudeProjectDirCandidates: readers.claudeProjectDirCandidates,
    findClaudeCodeSessionTranscriptCandidates: (
      sessionId,
      cwd,
      configDir = namedFolder(),
    ) =>
      readers.findClaudeCodeSessionTranscriptCandidates(
        sessionId,
        cwd,
        configDir,
      ),
    reportPluginLaunchFailure: (error, source) =>
      log.warn(`[claude-host] ${source} failed`, error),
    session,
    ollama: narrow<ClaudeRuntimeHostPort['ollama']>('ollama', {
      unsupportedPlatformMessage:
        "Ollama models can't run in background Claude turns.",
    }),
  });

  const agentSession = createDaemonAgentSessionHostPort(options);

  return Object.freeze({ runtime, session: agentSession });
}
