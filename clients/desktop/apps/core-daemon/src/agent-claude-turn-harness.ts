import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CanUseTool,
  HookCallback,
  HookJSONOutput,
  Options as QueryOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { configureAgentHostHooks } from '@canopy/core-runtime/node/agent/host-hooks';
import {
  configureCodexProviderRuntime,
  hasCodexProviderRuntime,
  type CodexProviderRuntimePort,
} from '@canopy/core-runtime/node/agent/providers/codex';
import {
  configureClaudeRuntimeHostPort,
  hasClaudeRuntimeHostPort,
} from '@canopy/core-runtime/node/agent/providers/claude';
import {
  configureAgentSessionHostPort,
  hasAgentSessionHostPort,
  type AgentProvider,
  type AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { isPluginFreeClaudeTurn } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  ClaudeCodeProvider,
  installHostedClaudeSdkAttempt,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';
import type { AgentInterfacePort } from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { createAgentHostClaudeLaunchReaders } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-launch-readers';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  pluginFreeSession,
  type PluginFreeCanopyRoute,
} from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import type { DaemonAgentHostServeOptions } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import {
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { CanopyToolServerRegistration } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import {
  createDaemonClaudeHostPorts,
  DaemonClaudeHostPortRefusedError,
  narrow,
  type DaemonClaudeHostTurn,
  type ClaudeMcpHttpProxyService,
} from './agent-claude-host-ports';

/*
 * The daemon agent host's Claude turn harness (CAN-9909 G0-3b-2): one new
 * Claude session per turn, in the narrow shape the hosted gate admitted, run
 * by the Claude session code on the G0-3b-1 host ports (installed once per
 * process; each turn's answers are bound with AsyncLocalStorage, so a member
 * called outside a turn refuses). Every SDK attempt passes the plugin-free
 * isolation last: one toolless, daemon-minted Canopy route, so the worker
 * never holds a route that can write. Approvals are denied and the Bot gate
 * refuses tools; no attempt skips permissions, and a tool check that fails
 * denies the tool. The turn is accepted on the CLI's first turn message
 * (never a setup frame) and ends on the root `result`, an `error` or abort.
 */

export const DAEMON_CLAUDE_APPROVAL_UNAVAILABLE =
  'Approvals are not available on the daemon agent host.';

export const DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE =
  'This Bot chat cannot use tools on the daemon agent host.';

export const DAEMON_CLAUDE_TOOL_CHECK_FAILED =
  'The tool check did not finish, so the tool was not run.';

/** How long a PreToolUse hook may take before its tool is denied. */
export const DAEMON_CLAUDE_TOOL_CHECK_DEADLINE_MS = 30_000;

/** The SDK's own hook timeout (seconds), past the deadline: the deny wins. */
const HOOK_MATCHER_TIMEOUT_S = 60;

type PreToolUseMatcher = NonNullable<
  NonNullable<QueryOptions['hooks']>['PreToolUse']
>[number];

const deniedTool = (): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: DAEMON_CLAUDE_TOOL_CHECK_FAILED,
  },
});

/** A PreToolUse hook that denies its tool on a throw, reject, overrun or abort. */
function failClosedHook(hook: HookCallback, deadlineMs: number): HookCallback {
  return (input, toolUseID, options) =>
    new Promise<HookJSONOutput>((resolve) => {
      if (options.signal.aborted) return resolve(deniedTool());
      const settle = (output: HookJSONOutput): void => {
        clearTimeout(timer);
        options.signal.removeEventListener('abort', deny);
        resolve(output);
      };
      const deny = (): void => settle(deniedTool());
      const timer = setTimeout(deny, deadlineMs);
      options.signal.addEventListener('abort', deny, { once: true });
      void Promise.resolve()
        .then(() => hook(input, toolUseID, options))
        .then(settle, deny);
    });
}

function failClosedCanUseTool(canUseTool: CanUseTool): CanUseTool {
  return async (toolName, input, options) => {
    try {
      return await canUseTool(toolName, input, options);
    } catch {
      return { behavior: 'deny', message: DAEMON_CLAUDE_TOOL_CHECK_FAILED };
    }
  };
}

/**
 * The daemon's last word on an attempt: no permission skip (not even Full
 * Access), every tool check fails closed, and no prompt suggestions.
 */
export function failClosedSdkOptions(
  options: QueryOptions,
  deadlineMs: number = DAEMON_CLAUDE_TOOL_CHECK_DEADLINE_MS,
): QueryOptions {
  const { hooks, canUseTool } = options;
  const preToolUse = hooks?.PreToolUse;
  const guard = (matcher: PreToolUseMatcher): PreToolUseMatcher => ({
    ...matcher,
    timeout: HOOK_MATCHER_TIMEOUT_S,
    // A hook the SDK or the CLI fails blocks the tool too.
    onFailure: 'block',
    hooks: matcher.hooks.map((hook) => failClosedHook(hook, deadlineMs)),
  });
  return {
    ...options,
    permissionMode: 'default',
    allowDangerouslySkipPermissions: false,
    promptSuggestions: false,
    ...(canUseTool && { canUseTool: failClosedCanUseTool(canUseTool) }),
    ...(hooks &&
      preToolUse && {
        hooks: { ...hooks, PreToolUse: preToolUse.map(guard) },
      }),
  };
}

/** The read's value, or null once it fails, aborts or overruns `deadlineMs`. */
function untilAborted<T>(
  read: () => Promise<T | null | undefined> | undefined,
  signal: AbortSignal,
  deadlineMs?: number,
): Promise<T | null> {
  return new Promise((resolve) => {
    const onAbort = (): void => resolve(null);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer =
      deadlineMs === undefined ? undefined : setTimeout(onAbort, deadlineMs);
    void Promise.resolve()
      .then(read)
      .then(
        (value) => resolve(value ?? null),
        () => resolve(null),
      )
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      });
  });
}

/** How long a turn waits for its chat's previous session to tear down. */
export const DAEMON_CLAUDE_TEARDOWN_WAIT_MS = 30_000;

type ClaudeHarness = NonNullable<DaemonAgentHostServeOptions['claudeHarness']>;
type Outcome = Awaited<ReturnType<ClaudeHarness['run']>>;

/** How the harness registers a turn's toolless Canopy route. */
export interface DaemonClaudeTurnRoutes {
  register(signal: AbortSignal): CanopyToolServerRegistration;
}

export interface DaemonClaudeTurnHarnessOptions {
  readonly dataDir: string;
  /** The tool namespace the plugin-free isolation accepts. */
  readonly toolsNamespace: string;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly routes: DaemonClaudeTurnRoutes;
  /** The daemon's preference document; unreadable, the turn fails. */
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
}

interface BoundTurn {
  readonly host: DaemonClaudeHostTurn;
  /** The daemon's preferences, read when the turn started (fail closed). */
  readonly preferences: PreferencesData;
  readonly route: PluginFreeCanopyRoute;
  readonly isolate: (options: QueryOptions) => QueryOptions;
}

let bound:
  | { readonly dataDir: string; readonly turns: AsyncLocalStorage<BoundTurn> }
  | undefined;

/** Installs the process-wide ports and the attempt hook, once. */
function installOnce(
  options: DaemonClaudeTurnHarnessOptions,
): AsyncLocalStorage<BoundTurn> {
  const { dataDir } = options;
  if (bound) {
    // One data root per process: another root's turns never share these.
    if (bound.dataDir !== dataDir)
      throw new DaemonClaudeHostPortRefusedError('install');
    return bound.turns;
  }
  // Another host's ports here would answer for these turns.
  if (
    hasClaudeRuntimeHostPort() ||
    hasAgentSessionHostPort() ||
    hasCodexProviderRuntime()
  )
    throw new DaemonClaudeHostPortRefusedError('install');
  const turns = new AsyncLocalStorage<BoundTurn>();
  const route = (member: string): PluginFreeCanopyRoute => {
    const turn = turns.getStore();
    if (!turn) throw new DaemonClaudeHostPortRefusedError(member);
    return turn.route;
  };
  const ports = createDaemonClaudeHostPorts({
    dataDir,
    log: { warn: () => undefined, error: () => undefined },
    readers: createAgentHostClaudeLaunchReaders(),
    isolation: pluginFreeSession,
    turnFrames: {
      ingestProviderEventWithResult: () =>
        Promise.resolve({
          outcome: 'not_ingested',
          reason: 'chat_state_not_composed',
          published: false,
        }),
    },
    turn: () => turns.getStore()?.host,
    // The snapshot this turn read at its start; outside a turn, refused.
    readPreferences: () => {
      const turn = turns.getStore();
      if (!turn) throw new DaemonClaudeHostPortRefusedError('readPreferences');
      return Promise.resolve(turn.preferences);
    },
    // The gate admitted only turns with every secret fact absent.
    ambientSecretDenyRules: () => [],
    // The isolation replaces every MCP server with this turn's route.
    mcpHttpProxy: narrow<ClaudeMcpHttpProxyService>('mcpHttpProxy', {
      registerCanopyWorktreeSessionRoute: () =>
        Promise.resolve(route('registerCanopyWorktreeSessionRoute').url),
      getCanopyWorktreeMcpUrl: () => route('getCanopyWorktreeMcpUrl').url,
      getCanopyWorktreeUiMcpUrl: () => route('getCanopyWorktreeUiMcpUrl').url,
      unregisterRoutesForSession: () => undefined,
      unregisterCanopyWorktreeSessionRoute: () => undefined,
    }),
  });
  // No power blocker, renderer or model gateway here: nothing to hold or push.
  configureAgentHostHooks({
    wakeLock: { acquire: () => undefined, release: () => undefined },
    publishClaudeModSurfacePush: () => undefined,
    publishModelGatewayCredentialChanged: () => undefined,
  });
  // Session teardown releases Codex gateway routes; there are none here.
  configureCodexProviderRuntime(
    narrow<CodexProviderRuntimePort>('CodexProviderRuntimePort', {
      getCodexGatewayProxyService: () =>
        narrow<
          ReturnType<CodexProviderRuntimePort['getCodexGatewayProxyService']>
        >('codexGatewayProxy', { unregisterRoutesForSession: () => undefined }),
    }),
  );
  configureClaudeRuntimeHostPort(ports.runtime);
  configureAgentSessionHostPort(ports.session);
  installHostedClaudeSdkAttempt((options) => {
    const turn = turns.getStore();
    if (!turn) throw new DaemonClaudeHostPortRefusedError('sdkAttempt');
    return failClosedSdkOptions(turn.isolate(options));
  });
  bound = { dataDir, turns };
  return turns;
}

type ApprovalSession = ReturnType<
  AgentInterfacePort['broker']['createApprovalSession']
>;

/** Denies every approval; any other member refuses. */
const denyAll = narrow<ApprovalSession>('approvalSession', {
  check: () =>
    Promise.resolve({
      decision: 'deny' as const,
      message: DAEMON_CLAUDE_APPROVAL_UNAVAILABLE,
    }),
  setMode: () => undefined,
  reevaluatePendingApprovals: () => Promise.resolve(),
  invalidatePending: () => undefined,
  fileWriteNarrowingInFlight: () => false,
  dispose: () => undefined,
});

/**
 * Each chat's slot, held until its session's teardown ends (a second session
 * would displace the first one's); the chat's next turn waits for it.
 */
const chatSlots = new Map<string, Promise<void>>();

const interfacePort = narrow<AgentInterfacePort>('interfacePort', {
  broker: narrow<AgentInterfacePort['broker']>('broker', {
    createApprovalSession: () => denyAll,
  }),
});

/**
 * SDK messages the CLI sends only once it took the prompt, each with its
 * `session_id` (the session's synthetic results carry none). A `system`
 * frame is setup, sent before the prompt is read, and a lone `result` is
 * what a CLI that refuses to start reports: neither accepts.
 */
const CLI_MESSAGE_TYPES = new Set(['assistant', 'user', 'stream_event']);

/** A field of an SDK message, or undefined when the message is no object. */
function field(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null
    ? Reflect.get(data, key)
    : undefined;
}

function fits(payload: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(payload) ?? 'null') <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

/** A terminal result that fits the frame limit, trimmed if it does not. */
function terminalPayload(data: unknown): unknown {
  if (fits(data)) return data;
  const [subtype, is_error, session_id] = [
    'subtype',
    'is_error',
    'session_id',
  ].map((key) => field(data, key));
  return { type: 'result', subtype, is_error, session_id };
}

export function createDaemonClaudeTurnHarness(
  options: DaemonClaudeTurnHarnessOptions,
): ClaudeHarness {
  return {
    async run({
      params,
      session,
      claudeRouting,
      isolation,
      signal,
      emit,
      accepted,
    }) {
      const { launch } = params;
      // The host's own check of the gate's narrow shape: never widen it here.
      if (
        !launch ||
        !claudeRouting ||
        !isPluginFreeClaudeTurn(params) ||
        session.providerSessionId !== null ||
        launch.session.providerSessionId !== null ||
        launch.session.reconstructionSeedId !== null ||
        launch.session.fork !== null ||
        launch.mode.planMode === true ||
        launch.prompt.blocks.some((block) => block.type !== 'text')
      )
        return 'failed';
      // The outcome is reported once it settles; the chat's slot is freed
      // only after the session's teardown. Slots chain, so the chat's next
      // turn waits (bounded) for it instead of failing on a busy chat.
      const chatKey = JSON.stringify(params.scope);
      const previous = chatSlots.get(chatKey);
      let release = (): void => undefined;
      const mine = new Promise<void>((done) => {
        release = done;
      });
      const slot = Promise.all([previous, mine]).then(() => undefined);
      chatSlots.set(chatKey, slot);
      void slot.then(() => {
        if (chatSlots.get(chatKey) === slot) chatSlots.delete(chatKey);
      });
      let teardown: Promise<void> | undefined;
      try {
        if (
          previous &&
          !(await untilAborted(
            () => previous.then(() => true),
            signal,
            DAEMON_CLAUDE_TEARDOWN_WAIT_MS,
          ))
        )
          return 'failed';
        return await runTurn((pending) => {
          teardown = pending;
        });
      } catch {
        return 'failed';
      } finally {
        void (teardown ?? Promise.resolve()).finally(release);
      }
      async function runTurn(
        tearingDown: (pending: Promise<void>) => void,
      ): Promise<Outcome> {
        if (!launch || !claudeRouting) return 'failed';
        // A cancel during these reads fails the turn at once.
        const cwd = await untilAborted(
          () =>
            options
              .resolveCwd(params.scope, launch.cwdRootId)
              .then((root) => verifiedCwd(root)),
          signal,
        );
        if (!cwd || signal.aborted) return 'failed';
        const read = await untilAborted(
          () => options.readPreferences(),
          signal,
        );
        if (!read || signal.aborted) return 'failed';
        const turns = installOnce(options);
        const ended = new AbortController();
        const registration = options.routes.register(
          AbortSignal.any([signal, ended.signal]),
        );
        const route: PluginFreeCanopyRoute = {
          serverName: options.toolsNamespace,
          type: 'http',
          url: registration.url,
          headers: { Authorization: registration.authorization },
        };
        const turn: BoundTurn = {
          route,
          // No composer shows a prompt suggestion here: none is asked for.
          preferences: { ...read, promptSuggestionsEnabled: false },
          host: {
            // What the gate proved; memory off and the Bot gate on are
            // cautious defaults (the launch says neither).
            routing: claudeRouting,
            owner: { kind: 'personal' },
            nativeAuthenticated: true,
            modelPermitted: true,
            localMemoryEnabled: false,
            botModeToolRefusal: () =>
              Promise.resolve(DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE),
          },
          // Every field the isolation owns is taken from it.
          isolate: (sdk) => ({
            ...sdk,
            ...isolation.tools.isolateSdkOptions(sdk, route),
          }),
        };
        const model = params.model ?? launch.model.selectedModelId;
        const instructions = launch.instructions;
        const sessionOptions: AgentSessionOptions = {
          cwd,
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
          chatId: params.scope.chatId,
          providerType: 'claude',
          executionHarness: 'claude',
          assistantMode: 'default',
          approvalMode: launch.approval.mode,
          planMode: false,
          ...(model !== null && { model }),
          ...(launch.model.thinkingLevel !== null && {
            thinkingLevel: launch.model.thinkingLevel,
          }),
          ...(instructions.systemPromptAppend !== null && {
            systemPromptAppend: instructions.systemPromptAppend,
          }),
          ...(instructions.globalInstructionsBlock !== null && {
            globalInstructionsBlock: instructions.globalInstructionsBlock,
          }),
          pluginSelections: {
            collectionIds: [],
            pluginRefs: [],
            skillRefs: [],
          },
          applyGlobalPluginDefaults: false,
          deferredToolsAllowed: false,
          codeGraphToolsAdvertised: false,
          rtkEnabled: false,
          interfaceTools: [],
          accountProxyRouting: 'off',
        };
        let agent: ReturnType<AgentProvider['createSession']> | undefined;
        let unlisten: (() => void) | undefined;
        const text = launch.prompt.blocks
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n\n');
        try {
          return await turns.run(turn, () =>
            runInAgentWorker(
              { kind: 'turn', runId: params.turnRunId },
              () =>
                new Promise<Outcome>((resolve) => {
                  let taken = false;
                  let frames = 0;
                  let open = true;
                  const settle = (outcome: Outcome): void => {
                    if (!open) return;
                    open = false;
                    resolve(outcome);
                  };
                  const onEvent = (data: unknown): void => {
                    if (!open) return;
                    const type = field(data, 'type');
                    if (
                      !taken &&
                      CLI_MESSAGE_TYPES.has(String(type)) &&
                      typeof field(data, 'session_id') === 'string'
                    ) {
                      taken = true;
                      accepted();
                    }
                    // The main agent's result; a sub-agent's never ends it.
                    const terminal =
                      type === 'result' &&
                      field(data, 'parent_tool_use_id') == null;
                    // Only a taken turn with frames before its result completes.
                    const completed =
                      frames > 0 &&
                      field(data, 'subtype') === 'success' &&
                      field(data, 'is_error') !== true;
                    if (taken && (terminal || fits(data))) {
                      frames += 1;
                      emit({
                        kind: 'transcript',
                        terminal,
                        payload: terminal ? terminalPayload(data) : data,
                      });
                    }
                    // An error the session reports ends the turn, failed.
                    if (type === 'error') settle('failed');
                    else if (terminal)
                      settle(completed ? 'completed' : 'failed');
                  };
                  const created = new ClaudeCodeProvider().createSession(
                    sessionOptions,
                    onEvent,
                    interfacePort,
                  );
                  agent = created;
                  const stop = (): void => {
                    settle('failed');
                    void Promise.resolve()
                      .then(() => created.cancel())
                      .catch(() => undefined);
                  };
                  if (signal.aborted) return stop();
                  signal.addEventListener('abort', stop, { once: true });
                  unlisten = (): void =>
                    signal.removeEventListener('abort', stop);
                  created.sendMessage(text, {
                    userMessageId: launch.prompt.messageId,
                    userInitiatedTurn: true,
                  });
                }),
            ),
          );
        } catch {
          return 'failed';
        } finally {
          unlisten?.();
          ended.abort();
          registration.close();
          // Teardown never changes a settled outcome, even if it throws.
          tearingDown(
            Promise.resolve()
              .then(() => agent?.destroy())
              .catch(() => undefined),
          );
        }
      }
    },
  };
}
