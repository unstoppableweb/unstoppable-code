import { spawn as spawnChild } from 'node:child_process';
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
import type { AgentHostClaudeLaunchReaders } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-launch-readers';
import type { ClaudeTurnRouting } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-turn-routing';
import type { PluginFreeSessionIsolation } from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
  type PreferencesData,
} from '@canopy/desktop-shared/types';

/*
 * The daemon agent host's Claude host ports (CAN-9909 G0-3b-1). The Claude
 * session reaches its host only through three process-wide ports: the Claude
 * runtime host port, its `session` members, and the agent session host port.
 * Electron main answers them from its services; this module answers the
 * narrow set a worktree Claude turn calls in the daemon: a new session, a
 * resume or whole-history fork of the chat's stored session, in plan mode or
 * not (CAN-9909). No plugins, attachments, point-in-time forks, plan review,
 * delegation, ledger tools, code graph, account proxy, AI Credits or gateway
 * routes, Ollama or ambient secrets: the hosted turn gate refuses those
 * turns before launch, and the harness ends a plan exit itself (no plan
 * review port is answered here). Every other member
 * throws `DaemonClaudeHostPortRefusedError` when called, so a turn that
 * reaches one fails typed instead of reaching a main-only service.
 *
 * The G0-3b-2 Claude turn harness composes these.
 * Per-turn answers come from `turn()`, which the harness binds to the turn it
 * runs; with no current turn those members refuse. An unanswered member that
 * is an object refuses on its first property read, so nested calls fail typed
 * too.
 */

export const DAEMON_CLAUDE_HOST_PORT_REFUSED =
  'daemon_claude_host_port_refused';

export class DaemonClaudeHostPortRefusedError extends Error {
  readonly code = DAEMON_CLAUDE_HOST_PORT_REFUSED;
  constructor(readonly member: string) {
    super(`Claude turns run in the background can't use ${member}.`);
    this.name = 'DaemonClaudeHostPortRefusedError';
  }
}

/** What the harness knows about the turn it runs, from its admitted facts. */
export interface DaemonClaudeHostTurn {
  readonly routing: ClaudeTurnRouting;
  readonly owner: WorkOwner | undefined;
  readonly nativeAuthenticated: boolean;
  readonly modelPermitted: boolean;
  readonly localMemoryEnabled: boolean;
  /**
   * The bound turn's Bot-mode decision. Null passes this gate only; the
   * ordinary approval check still applies.
   */
  readonly botModeToolRefusal: ClaudeSessionHostToolsPort['botModeToolRefusal'];
  /**
   * The turn-scoped loopback lease's env from main's attestation (CAN-6995
   * native_auth option A), applied last to the CLI's spawn env only.
   */
  readonly routeEnv?: Readonly<Record<string, string>>;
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
  /** The turn the calling session runs, or undefined outside one. */
  readonly turn: () => DaemonClaudeHostTurn | undefined;
  /** Read/Edit deny rules for every chat's ambient secret files. */
  readonly ambientSecretDenyRules: () => string[];
  /** The daemon's own preferences read (the daemon owns preferences). */
  readonly readPreferences: () => Promise<PreferencesData>;
  /**
   * The daemon's own environment, for host lookups the isolated child env
   * can't answer (Git Bash on Windows). Defaults to `process.env`.
   */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** The daemon's tool-route service; without it, route members refuse. */
  readonly mcpHttpProxy?: ClaudeMcpHttpProxyService;
  readonly spawn?: typeof spawnChild;
  readonly platform?: NodeJS.Platform;
  /** True once the harness stopped (a teardown overran): no CLI spawns. */
  readonly stopped?: () => boolean;
}

export type ClaudeMcpHttpProxyService = ReturnType<
  ClaudeSessionHostToolsPort['getMcpHttpProxyService']
>;

export interface DaemonClaudeHostPorts {
  readonly runtime: ClaudeRuntimeHostPort;
  readonly session: AgentSessionHostPort;
}

/** Keys that callers probe on any value (await, Jest, JSON, React). */
const PROBED_KEYS = new Set([
  'then',
  'toJSON',
  'asymmetricMatch',
  '$$typeof',
  'nodeType',
]);

/**
 * A refusal for an unanswered member: calling it throws typed, and so does
 * reading a property of it, for members that are objects.
 */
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

/** `answered` as `T`; any other member reads as a typed refuser. */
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

/** A dropped event's bounded metadata; never its payload. */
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

const MOD_FLAGS: ReadonlySet<string> = new Set([
  CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
]);

/** Recorders whose every member is a no-op (observability with no sink here). */
function silent<T extends object>(): T {
  const noop = (): undefined => undefined;
  return new Proxy(Object.freeze({}), {
    get: (_target, key) =>
      typeof key === 'symbol' || key === 'then' ? undefined : noop,
  }) as T;
}

const noSkillUsage: ClaudeSkillUsageTracker = Object.freeze({
  startTurn: (id: string) => ({ id, eligible: false, used: new Set<string>() }),
  currentTurn: () => undefined,
  endTurn: () => undefined,
  observeInvocation: () => undefined,
  observeEntry: () => undefined,
  claimToolCall: () => undefined,
  dispose: () => undefined,
});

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
    resolveAiCreditsRoutingDecision: (...args) =>
      current(
        'resolveAiCreditsRoutingDecision',
      ).routing.billing.resolveAiCreditsRoutingDecision(...args),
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
    // An account proxy never routes a daemon turn: the gate refused those.
    isAiCreditsChosenOverAccountProxy: () => true,
    emitAiCreditsRoutingStatus: (emit, provider, active, accountProxyRouted) =>
      emit({
        type: AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
        active,
        ...(accountProxyRouted ? { accountProxyRouted: true } : {}),
        provider,
      }),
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
      // No account proxy routes a daemon turn: the gate refused those.
      buildAccountProxyUsageLimitedEntry: () => null,
      // No account-change auto-resume here: the error frame is delivered as is.
      classifyAccountChangeResume: () => null,
      noteChatSessionEvent: () => null,
      getAttentionTracker: () => silent(),
      getExecutionObservabilityIngest: () => silent(),
      // No context-usage sink on this host: the snapshot is not recorded.
      claudeContextEndTokens: () => undefined,
      captureClaudeContextSnapshot: ({ summary }) => {
        summary.catch(() => undefined);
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
    loadCachedInventory: () => isolation.tools.loadCachedInventory(),
    createSkillUsageTracker: () => noSkillUsage,
    getMcpHttpProxyService: () =>
      options.mcpHttpProxy ??
      narrow<ClaudeMcpHttpProxyService>('mcpHttpProxy', {
        unregisterRoutesForSession: () => undefined,
        unregisterCanopyWorktreeSessionRoute: () => undefined,
      }),
    rejectAllPendingMcpRequestsForSession: () => undefined,
    mayExposeLedgerTools: () => false,
    managedDelegationEnabled: () => false,
    botModeToolRefusal: (chat, toolName, toolInput) =>
      current('botModeToolRefusal').botModeToolRefusal(
        chat,
        toolName,
        toolInput,
      ),
  });

  const workspace = narrow<ClaudeSessionHostWorkspacePort>('workspace', {
    // No code graph on this host: the session's per-call checks all say no.
    isCodeGraphAvailableForWorkspace: () => false,
    buildCodeGraphAvailabilityPrompt: () => undefined,
    codeGraph: narrow<ClaudeSessionHostWorkspacePort['codeGraph']>(
      'workspace.codeGraph',
      {
        steeringContext: '',
        buildPreToolUseContext: () => undefined,
        isBuildToolName: () => false,
        isPostToolUse: () => false,
        isToolName: () => false,
      },
    ),
    // The gate admits no attachment turns; one that names files refuses.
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
    // The gate admits only turns with no secrets: no ambient env, no redirect.
    openClaudeAmbientSecretEnv: () => Promise.resolve(null),
    secretFileReadRedirect: () => Promise.resolve(null),
    ambientSecretModeChanged: () => Promise.resolve(),
    ambientSecretDenyRules: () => options.ambientSecretDenyRules(),
    addSessionSlashCommands: () => Promise.resolve(),
  });

  const refuseIfStopped = (): void => {
    if (options.stopped?.())
      throw new DaemonClaudeHostPortRefusedError('process.stopped');
  };
  const hostProcess = narrow<ClaudeSessionHostProcessPort>('process', {
    spawnClaudeCodeProcessOffMain: (spawnOptions, owner) => {
      // The SDK builds its arguments synchronously after the attempt hook's
      // check: a deadline that passed meanwhile stops the CLI, before any
      // other refusal and again right before the spawn.
      refuseIfStopped();
      // Fail closed on Windows: without the owned-tree adapter (a
      // kill-on-close job, G0-3b-2b) a CLI's tools could outlive it.
      if ((options.platform ?? process.platform) === 'win32')
        throw new DaemonClaudeHostPortRefusedError('process.ownedTree');
      // Main's lease for this turn wins over anything the session composed.
      const env: NodeJS.ProcessEnv = {
        ...spawnOptions.env,
        ...options.turn()?.routeEnv,
      };
      // Claude's Bash tool needs Git Bash on Windows; the isolated env drops it.
      if (
        (options.platform ?? process.platform) === 'win32' &&
        !env.CLAUDE_CODE_GIT_BASH_PATH
      ) {
        const gitBash = resolveWindowsGitBash(options.hostEnv ?? process.env);
        if (gitBash) env.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
      }
      const startedAt = Date.now();
      // POSIX: the CLI leads its own process group, so a kill or abort
      // reaches the tools it started too. Windows tree ownership (job
      // object) comes with the daemon's owned-child spawn in G0-3b-2b.
      const group = (options.platform ?? process.platform) !== 'win32';
      refuseIfStopped();
      const child = (options.spawn ?? spawnChild)(
        spawnOptions.command,
        spawnOptions.args,
        {
          ...(spawnOptions.cwd !== undefined && { cwd: spawnOptions.cwd }),
          env,
          ...(group
            ? { detached: true }
            : spawnOptions.signal && { signal: spawnOptions.signal }),
          killSignal: 'SIGKILL',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
      if (group) {
        const killOne = child.kill.bind(child);
        // Once the leader exits, its group is reaped and never signalled
        // again, so a recycled group id can't be hit.
        let reaped = false;
        const killGroup = (signal?: NodeJS.Signals | number): boolean => {
          if (child.pid === undefined || reaped) return killOne(signal);
          try {
            // The group signal reaches the leader too; it is not sent twice.
            process.kill(-child.pid, signal ?? 'SIGTERM');
            return true;
          } catch {
            return killOne(signal);
          }
        };
        child.kill = killGroup;
        const { signal } = spawnOptions;
        if (signal) {
          const onAbort = (): void => {
            killGroup('SIGKILL');
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
          // `close` also follows a failed spawn, which emits no `exit`.
          child.once('close', () =>
            signal.removeEventListener('abort', onAbort),
          );
        }
        // Tools the CLI left running die with it: nothing reads them after.
        // The group id can't be reused while a member lives; an empty one
        // only after the pid space wraps, not within this tick. Windows and
        // full tree ownership come with the owned-child spawn in G0-3b-2b.
        child.once('exit', () => {
          killGroup('SIGKILL');
          reaped = true;
        });
      }
      // The SDK listens too; this keeps an unheard abort from throwing here.
      child.on('error', () => undefined);
      child.once('spawn', () => {
        if (child.pid !== undefined)
          owner?.recordDiagnostic({
            kind: 'claude_process_started',
            pid: child.pid,
          });
      });
      child.once('exit', (exitCode, signal) => {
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
      });
      return child;
    },
    // A direct child has pipe backpressure; there is no proxy credit to hold.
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

  const runtime = narrow<ClaudeRuntimeHostPort>('ClaudeRuntimeHostPort', {
    // Mods need main's preferences and consent: never on for a daemon turn.
    isFeatureFlagEnabled: (key) =>
      !MOD_FLAGS.has(key) &&
      (options.turn()?.routing.isFeatureFlagEnabled(key) ?? false),
    logWarn: (message, context) => log.warn(message, context),
    getDataDir: () => options.dataDir,
    resolveAmbientClaudePluginIds: readers.resolveAmbientClaudePluginIds,
    readClaudeEnabledPlugins: readers.readClaudeEnabledPlugins,
    getClaudeCodeProjectsDir: readers.getClaudeCodeProjectsDir,
    claudeProjectDirCandidates: readers.claudeProjectDirCandidates,
    findClaudeCodeSessionTranscriptCandidates:
      readers.findClaudeCodeSessionTranscriptCandidates,
    reportPluginLaunchFailure: (error, source) =>
      log.warn(`[claude-host] ${source} failed`, error),
    session,
    ollama: narrow<ClaudeRuntimeHostPort['ollama']>('ollama', {
      unsupportedPlatformMessage:
        "Ollama models can't run in background Claude turns.",
    }),
  });

  const agentSession = narrow<AgentSessionHostPort>('AgentSessionHostPort', {
    turnFrames: options.turnFrames,
    logging: Object.freeze({
      warn: (message: string, context?: unknown) => log.warn(message, context),
      error: (message: string, error: unknown) => log.error(message, error),
    }),
    getExecutionObservabilityIngest: () => silent(),
    rejectAllForSession: () => undefined,
    // Each turn's routing and plugin defaults are fixed at launch, and no
    // applied-approval registry is read here: nothing to subscribe to.
    setAppliedApprovalReader: () => undefined,
    readPreferencesFile: () => options.readPreferences(),
    subscribeAiCreditsRoutingModeChanges: () => (): void => undefined,
    subscribePluginDefaultsRevision: () => (): void => undefined,
    backgroundAndQueue: narrow<AgentSessionHostPort['backgroundAndQueue']>(
      'backgroundAndQueue',
      {
        flushAndStopOutputPollingForSession: () => Promise.resolve(),
        // No telemetry sink on this host.
        flushTelemetryWorktreeNow: () => Promise.resolve(),
        // No background-task UI on this host: nothing to notify at session end.
        emitSessionEndedBackgroundTaskNotification: () => undefined,
        // Optional: absent, so the session skips it.
        noteInterruptedBotChats: undefined,
      },
    ),
  });

  return Object.freeze({ runtime, session: agentSession });
}
