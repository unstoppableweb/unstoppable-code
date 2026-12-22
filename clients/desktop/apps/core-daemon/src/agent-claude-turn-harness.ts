import {
  bindClaudeBotTools,
  type DaemonBotToolCheck,
} from './agent-claude-bot-tools';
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
  pluginFreeSystemPromptAppend,
  type PluginFreeCanopyRoute,
} from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import type { DaemonAgentHostServeOptions } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import {
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type {
  CanopyToolServerRegistration,
  CanopyToolUiPort,
} from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { DaemonAgentTurnWaits } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import {
  createDaemonClaudeHostPorts,
  DaemonClaudeHostPortRefusedError,
  narrow,
  type DaemonClaudeHostTurn,
  type ClaudeMcpHttpProxyService,
} from './agent-claude-host-ports';
import { isAdmittedClaudeSession } from './agent-claude-turn-admission';

/**
 * The provider each turn's session comes from. Core-plane tests observe its
 * sessions through this worker-plane module: they may import no provider
 * session module themselves.
 */
export { ClaudeCodeProvider };

/*
 * The daemon agent host's Claude turn harness (CAN-9909 G0-3b-2): one
 * Claude session per turn (new, resumed or forked, in plan mode or not), in
 * the narrow shape the hosted gate admitted, run
 * by the Claude session code on the G0-3b-1 host ports (installed once per
 * process; each turn's answers are bound with AsyncLocalStorage, so a member
 * called outside a turn refuses). Every SDK attempt passes the plugin-free
 * isolation last: one toolless, daemon-minted Canopy route, so the worker
 * never holds a route that can write. Bot calls pass the mode gate. Ordinary
 * approvals are denied except AskUserQuestion on that route while the turn's
 * question waits are bound (S2b); no attempt skips permissions, and a tool
 * check that fails denies the tool. The turn is accepted on the CLI's first
 * turn message (never a setup frame) and ends on the root `result`, an
 * `error` or abort.
 */

export const DAEMON_CLAUDE_APPROVAL_UNAVAILABLE =
  'Approvals are not available on the daemon agent host.';

export { DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE } from './agent-claude-bot-tools';

export const DAEMON_CLAUDE_TOOL_CHECK_FAILED =
  'The tool check did not finish, so the tool was not run.';

/**
 * Main's answer to ExitPlanMode once it has shared the plan: the turn stops
 * and stays in plan mode until the user's next message. The daemon has no
 * plan review surface; the plan reaches the user in the transcript.
 */
export const DAEMON_CLAUDE_PLAN_EXIT_DENIED =
  'Plan shared with the user for review. Stay in plan mode and await their next message.';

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
    // As main ends a plan exit: the turn stops and waits for the user. The
    // session's plan review path needs a port the daemon refuses. The session
    // marks this deny's aborted-tools result as the plan handoff, so the turn
    // settles as done. Like main, this answers outside plan mode too.
    if (toolName === 'ExitPlanMode')
      return {
        behavior: 'deny',
        message: DAEMON_CLAUDE_PLAN_EXIT_DENIED,
        interrupt: true,
      };
    try {
      return await canUseTool(toolName, input, options);
    } catch {
      return { behavior: 'deny', message: DAEMON_CLAUDE_TOOL_CHECK_FAILED };
    }
  };
}

/**
 * The daemon's last word on an attempt: no permission skip (not even Full
 * Access), every tool check fails closed, and no prompt suggestions. A plan
 * mode turn runs in the CLI's plan mode, whatever the session asked for.
 */
export function failClosedSdkOptions(
  options: QueryOptions,
  deadlineMs: number = DAEMON_CLAUDE_TOOL_CHECK_DEADLINE_MS,
  planMode = false,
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
    permissionMode: planMode ? 'plan' : 'default',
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

/**
 * How long a session's teardown may take (G0-3b-2b). Past it the harness
 * stops: this process runs no more Claude turns.
 */
export const DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS = 10_000;

/**
 * How long a turn waits, before it is ready, for its chat's previous session
 * to end. Under the worker's ready timer (30 s), so the wait spends no
 * permission and its refusal is explicit; over the teardown deadline, so a
 * stalled teardown answers the stop, never a busy chat.
 */
export const DAEMON_CLAUDE_TEARDOWN_WAIT_MS = 20_000;

/** Why every Claude turn is refused once a teardown overran its deadline. */
export const DAEMON_CLAUDE_HOST_STOPPED =
  'A Claude session did not end in time, so this agent host runs no more Claude turns. Restart the app to run them again.';

/** Why a turn is refused while its chat's previous session has not ended. */
export const DAEMON_CLAUDE_CHAT_BUSY =
  "The chat's previous Claude session has not ended yet.";

type ClaudeHarness = NonNullable<DaemonAgentHostServeOptions['claudeHarness']>;
type Outcome = Awaited<ReturnType<ClaudeHarness['run']>>;

/**
 * How the harness registers a turn's Canopy route: toolless, or with `ui`
 * serving AskUserQuestion alone (CAN-9909 S2).
 */
export interface DaemonClaudeTurnRoutes {
  register(
    signal: AbortSignal,
    ui?: Pick<CanopyToolUiPort, 'requestUserAnswers'>,
  ): CanopyToolServerRegistration;
}

type RequestUserAnswers = NonNullable<CanopyToolUiPort['requestUserAnswers']>;

/**
 * AskUserQuestion over the turn's question waits (CAN-9909 S2): the question
 * crosses to the daemon as a `question` wait, and the person's answers,
 * keyed by question id or index, come back in the questions' order. A
 * secret request is never asked here, and a dismissal or an ended wait
 * rejects, which the tool reports as dismissed. Unanswered for the host's
 * 59 minutes, the wait expires and the tool tells the agent to ask in plain
 * text (S2b-ii).
 */
export function questionAnswers(
  waits: DaemonAgentTurnWaits,
): RequestUserAnswers {
  return async (questions, options) => {
    if (questions.some((question) => question.secretRequest !== undefined))
      throw new Error('A secret request is not asked on the daemon.');
    const response = await waits.openQuestion(
      {
        questions,
        ...(options?.toolUseId !== undefined && {
          toolUseId: options.toolUseId,
        }),
      },
      options?.signal,
    );
    if (response.kind !== 'answer') throw new Error('Dismissed.');
    return questions.map((question, index) => {
      // The host checked each answer's shape against the open question; a
      // missing one is never read as an empty selection (S2b-ii).
      const key = question.id || String(index);
      const answer: unknown = Object.prototype.hasOwnProperty.call(
        response.answers,
        key,
      )
        ? response.answers[key]
        : undefined;
      if (typeof answer !== 'object' || answer === null)
        throw new Error('Dismissed.');
      const selected: unknown = Reflect.get(answer, 'selectedOptions');
      const freeform: unknown = Reflect.get(answer, 'freeformText');
      return {
        ...(question.id ? { questionId: question.id } : {}),
        question: question.question,
        selectedOptions: Array.isArray(selected) ? selected.map(String) : [],
        ...(typeof freeform === 'string' && { freeformText: freeform }),
      };
    });
  };
}

export interface DaemonClaudeTurnHarnessOptions {
  readonly dataDir: string;
  /** The tool namespace the plugin-free isolation accepts. */
  readonly toolsNamespace: string;
  readonly checkBotTool?: DaemonBotToolCheck;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly routes: DaemonClaudeTurnRoutes;
  /** The daemon's preference document; unreadable, the turn fails. */
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  /** Tests only: shorter deadlines than the production ones. */
  readonly deadlines?: { readonly teardownMs: number; readonly waitMs: number };
  /**
   * The env of main's turn-scoped lease for a run (CAN-6995 native_auth
   * option A), read when the turn starts.
   */
  readonly routeEnv?: (
    turnRunId: string,
  ) => Readonly<Record<string, string>> | undefined;
}

interface BoundTurn {
  readonly host: DaemonClaudeHostTurn;
  /** The daemon's preferences, read when the turn started (fail closed). */
  readonly preferences: PreferencesData;
  readonly route: PluginFreeCanopyRoute;
  readonly isolate: (options: QueryOptions) => QueryOptions;
  /** The launch's plan mode: its attempts run in the CLI's plan mode. */
  readonly planMode: boolean;
  /**
   * The route's server while the turn's question waits are bound and the
   * turn runs (S2b); a callback that outlives the turn reads none.
   */
  readonly asks: () => string | undefined;
}

/** The one tool a turn with bound question waits may call (S2b I1). */
const ASK_TOOL = 'AskUserQuestion';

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
    stopped: harnessStopped,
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
    // The SDK spawns the CLI synchronously from here, after its start-up
    // awaits: a deadline that passed during them stops this CLI too.
    if (harnessStopped())
      throw new DaemonClaudeHostPortRefusedError('sdkAttempt.stopped');
    return failClosedSdkOptions(
      turn.isolate(options),
      undefined,
      turn.planMode,
    );
  });
  bound = { dataDir, turns };
  return turns;
}

type ApprovalSession = ReturnType<
  AgentInterfacePort['broker']['createApprovalSession']
>;

/**
 * Denies every approval but the bound turn's AskUserQuestion on its own
 * route (S2b); any other member refuses.
 */
const denyAll = narrow<ApprovalSession>('approvalSession', {
  check: (check) => {
    const asks = bound?.turns.getStore()?.asks();
    return Promise.resolve(
      asks !== undefined &&
        check.kind === 'mcp' &&
        check.server === asks &&
        check.tool === ASK_TOOL
        ? { decision: 'allow' as const }
        : {
            decision: 'deny' as const,
            message: DAEMON_CLAUDE_APPROVAL_UNAVAILABLE,
          },
    );
  },
  setMode: () => undefined,
  reevaluatePendingApprovals: () => Promise.resolve(),
  invalidatePending: () => undefined,
  fileWriteNarrowingInFlight: () => false,
  dispose: () => undefined,
});

/**
 * Each chat's slot, taken when a turn is prepared and held until its
 * session's teardown ends (a second session would displace the first one's),
 * or until the teardown overran its deadline: true only when it ended. The
 * chat's next turn waits for it before it is ready.
 */
const chatSlots = new Map<string, Promise<boolean>>();

/** The slot each prepared turn holds until it runs or ends unspent. */
const preparedSlots = new Map<string, (tornDown: boolean) => void>();

/** Set once a teardown overran its deadline: no Claude turn runs after it. */
let harnessStopFlag = false;

/**
 * Each pending teardown's deadline, on the monotonic clock: wall time can
 * jump either way, `performance.now()` cannot.
 */
const teardownDeadlines = new Set<{ readonly at: number }>();

/**
 * True once a teardown overran its deadline, including one whose timer has
 * not fired yet (a busy event loop runs it late). The stop then holds.
 */
function harnessStopped(): boolean {
  const now = performance.now();
  for (const deadline of teardownDeadlines)
    if (now >= deadline.at) harnessStopFlag = true;
  return harnessStopFlag;
}

/**
 * True once the teardown settles in time. Past the deadline, false, and the
 * harness stops: the slot is freed, so a stalled session never holds the
 * chat.
 */
function tornDownBy(
  teardown: Promise<void> | undefined,
  deadlineMs: number,
): Promise<boolean> {
  if (!teardown) return Promise.resolve(true);
  const deadline = { at: performance.now() + deadlineMs };
  teardownDeadlines.add(deadline);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (inTime: boolean): void => {
      clearTimeout(timer);
      teardownDeadlines.delete(deadline);
      if (!inTime) harnessStopFlag = true;
      resolve(inTime);
    };
    // Node can run a timer about 1 ms early: only a passed deadline stops
    // the harness. Before it, the timer waits out the rest.
    const expire = (ms: number): void => {
      timer = setTimeout(() => {
        const left = deadline.at - performance.now();
        if (left > 0) expire(Math.ceil(left));
        else end(false);
      }, ms);
      timer.unref?.();
    };
    expire(deadlineMs);
    // Settled after the deadline, before its timer ran: still overran.
    void teardown.then(() => end(performance.now() < deadline.at));
  });
}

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
  const [subtype, is_error, session_id, canopy_plan_handoff] = [
    'subtype',
    'is_error',
    'session_id',
    'canopy_plan_handoff',
  ].map((key) => field(data, key));
  return {
    type: 'result',
    subtype,
    is_error,
    session_id,
    ...(canopy_plan_handoff === true && { canopy_plan_handoff }),
  };
}

export function createDaemonClaudeTurnHarness(
  options: DaemonClaudeTurnHarnessOptions,
): ClaudeHarness {
  const teardownMs =
    options.deadlines?.teardownMs ?? DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS;
  const waitMs = options.deadlines?.waitMs ?? DAEMON_CLAUDE_TEARDOWN_WAIT_MS;
  return {
    /**
     * Before the turn is ready: waits (bounded) for the chat's previous
     * session to end, then takes the chat's slot. The daemon's acceptance
     * clock starts only after this, so a slow teardown never spends it.
     */
    async prepare(params, signal) {
      if (harnessStopped()) return DAEMON_CLAUDE_HOST_STOPPED;
      const { turnRunId } = params;
      const chatKey = JSON.stringify(params.scope);
      const previous = chatSlots.get(chatKey);
      const tornDown = previous
        ? await untilAborted(() => previous, signal, waitMs)
        : true;
      if (harnessStopped() || tornDown === false)
        return DAEMON_CLAUDE_HOST_STOPPED;
      // Still running, cancelled, or another turn took the chat meanwhile.
      const current = chatSlots.get(chatKey);
      if (
        tornDown === null ||
        signal.aborted ||
        (current !== undefined && current !== previous) ||
        preparedSlots.has(turnRunId)
      )
        return DAEMON_CLAUDE_CHAT_BUSY;
      let free: (torn: boolean) => void = () => undefined;
      const slot = new Promise<boolean>((done) => {
        free = done;
      });
      chatSlots.set(chatKey, slot);
      void slot.then(() => {
        if (chatSlots.get(chatKey) === slot) chatSlots.delete(chatKey);
      });
      preparedSlots.set(turnRunId, free);
      // A turn that ends before it runs (revoked, cancelled or the host's
      // end) frees the chat at once: it started no session.
      signal.addEventListener(
        'abort',
        () => {
          if (preparedSlots.get(turnRunId) !== free) return;
          preparedSlots.delete(turnRunId);
          free(true);
        },
        { once: true },
      );
      return null;
    },
    async run({
      params,
      session,
      claudeRouting,
      isolation,
      signal,
      emit,
      accepted,
      bindSteering,
      waits,
    }) {
      const { launch } = params;
      // Only a prepared turn runs: it holds its chat's slot.
      const free = preparedSlots.get(params.turnRunId);
      if (!free) return 'failed';
      preparedSlots.delete(params.turnRunId);
      let teardown: Promise<void> | undefined;
      // The host's own check of the gate's narrow shape: never widen it here.
      if (
        !launch ||
        !claudeRouting ||
        !isPluginFreeClaudeTurn(params) ||
        session.providerSessionId !== launch.session.providerSessionId ||
        !isAdmittedClaudeSession(launch.session) ||
        launch.mode.codexProposalMode !== null ||
        launch.prompt.blocks.some((block) => block.type !== 'text')
      ) {
        free(true);
        return 'failed';
      }
      // The outcome is reported once it settles. The chat's slot is freed
      // once the session's teardown ends, or at its deadline, which stops
      // the harness.
      try {
        return await runTurn((pending) => {
          teardown = pending;
        });
      } catch {
        return 'failed';
      } finally {
        void tornDownBy(teardown, teardownMs).then(free);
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
          ...(waits ? [{ requestUserAnswers: questionAnswers(waits) }] : []),
        );
        const route: PluginFreeCanopyRoute = {
          serverName: options.toolsNamespace,
          type: 'http',
          url: registration.url,
          headers: { Authorization: registration.authorization },
        };
        const asks = (): string | undefined =>
          waits && !signal.aborted && !ended.signal.aborted
            ? route.serverName
            : undefined;
        const routeEnv = options.routeEnv?.(params.turnRunId);
        const turn: BoundTurn = {
          route,
          // No composer shows a prompt suggestion here: none is asked for.
          preferences: { ...read, promptSuggestionsEnabled: false },
          host: {
            // The launch has not admitted local memory.
            routing: claudeRouting,
            owner: { kind: 'personal' },
            nativeAuthenticated: true,
            modelPermitted: true,
            localMemoryEnabled: false,
            ...(routeEnv && { routeEnv }),
            botModeToolRefusal: bindClaudeBotTools(
              params.scope,
              options.checkBotTool,
              AbortSignal.any([signal, ended.signal]),
              () => !harnessStopped(),
              () => {
                const server = asks();
                return server === undefined
                  ? undefined
                  : `mcp__${server}__${ASK_TOOL}`;
              },
            ),
          },
          // Every field the isolation owns is taken from it.
          isolate: (sdk) => ({
            ...sdk,
            ...isolation.tools.isolateSdkOptions(sdk, route),
          }),
          planMode: launch.mode.planMode === true,
          asks,
        };
        // The launch's session, as main's stored-session send sets it.
        const { providerSessionId, fork } = launch.session;
        const model = params.model ?? launch.model.selectedModelId;
        const instructions = launch.instructions;
        // The user's global instructions reach the CLI's system prompt as
        // main composes them: the snapshot on a resume or fork, else the block.
        const systemPromptAppend = pluginFreeSystemPromptAppend(
          instructions,
          providerSessionId !== null,
        );
        const sessionOptions: AgentSessionOptions = {
          cwd,
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
          chatId: params.scope.chatId,
          providerType: 'claude',
          executionHarness: 'claude',
          assistantMode: 'default',
          approvalMode: launch.approval.mode,
          planMode: turn.planMode,
          ...(providerSessionId !== null && {
            sdkSessionId: providerSessionId,
          }),
          ...(fork?.forkSession === true && { claudeForkSession: true }),
          ...(fork?.startsFresh === true && { claudeForkStartsFresh: true }),
          ...(model !== null && { model }),
          ...(launch.model.thinkingLevel !== null && {
            thinkingLevel: launch.model.thinkingLevel,
          }),
          ...(systemPromptAppend !== undefined && { systemPromptAppend }),
          ...(instructions.globalInstructionsBlock !== null && {
            globalInstructionsBlock: instructions.globalInstructionsBlock,
          }),
          ...(instructions.globalInstructionsSnapshot !== null && {
            globalInstructionsSnapshot: instructions.globalInstructionsSnapshot,
          }),
          pluginSelections: {
            collectionIds: [],
            pluginRefs: [],
            skillRefs: [],
          },
          applyGlobalPluginDefaults: false,
          deferredToolsAllowed:
            launch.capabilities.deferredToolsAllowed === true,
          codeGraphToolsAdvertised: false,
          rtkEnabled: false,
          interfaceTools: [],
          accountProxyRouting: 'off',
        };
        let agent: ReturnType<AgentProvider['createSession']> | undefined;
        let unlisten: (() => void) | undefined;
        // The live session's steering (CAN-9909 S1); the host offers a steer
        // only once a `steering` frame said the session takes one.
        bindSteering?.({
          // Claude names no turn, so a steer naming one is refused.
          target: () => agent?.getSteeringTarget?.(),
          steer: ({ text, attemptId, userMessageId, target }) => {
            const submit = agent?.submitSteeringInput?.bind(agent);
            if (!submit) return Promise.reject(new Error('No session.'));
            return submit(text, attemptId, userMessageId, target);
          },
          withdraw: (attemptId) =>
            agent?.withdrawSteeringInput?.(attemptId) ??
            Promise.resolve({ kind: 'unsupported', attemptId }),
        });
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
                    // Only a taken turn with frames before its result completes;
                    // a plan handed to the user ends it done, as in main.
                    const completed =
                      frames > 0 &&
                      ((field(data, 'subtype') === 'success' &&
                        field(data, 'is_error') !== true) ||
                        field(data, 'canopy_plan_handoff') === true);
                    if (taken && (terminal || fits(data))) {
                      frames += 1;
                      emit({
                        kind: 'transcript',
                        terminal,
                        payload: terminal ? terminalPayload(data) : data,
                      });
                    }
                    // What the session takes now; the host sends a change only.
                    const steering = taken
                      ? agent?.getSteeringCapabilities?.()
                      : undefined;
                    if (steering) emit({ kind: 'steering', ...steering });
                    // An error the session reports ends the turn, failed.
                    if (type === 'error') settle('failed');
                    else if (terminal)
                      settle(completed ? 'completed' : 'failed');
                  };
                  // The last check before a CLI starts: none after a stop.
                  if (harnessStopped()) return settle('failed');
                  const created = new ClaudeCodeProvider().createSession(
                    sessionOptions,
                    onEvent,
                    interfacePort,
                  );
                  agent = created;
                  const cancelSession = (): void => {
                    settle('failed');
                    void Promise.resolve()
                      .then(() => created.cancel())
                      .catch(() => undefined);
                  };
                  if (signal.aborted) return cancelSession();
                  signal.addEventListener('abort', cancelSession, {
                    once: true,
                  });
                  unlisten = (): void =>
                    signal.removeEventListener('abort', cancelSession);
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

/** A Claude session's binding, as the process-wide ports read it. */
export type DaemonClaudeBoundSession = BoundTurn;

/**
 * The harness's process-wide state, shared with the long-lived
 * plugin-capable sessions (CAN-9909 L3, agent-claude-plugin-sessions.ts).
 * They install the same ports once, take the same chat slots, stop with the
 * same deadline and deny approvals the same way, so a plugin-capable session
 * and a plugin-free turn never hold one chat at once. Nothing here changes
 * what a plugin-free turn does.
 */
export const daemonClaudeHarnessShared = Object.freeze({
  installOnce,
  harnessStopped,
  tornDownBy,
  untilAborted,
  chatSlots,
  createSession: (
    sessionOptions: AgentSessionOptions,
    onEvent: (data: unknown) => void,
  ): ReturnType<AgentProvider['createSession']> =>
    new ClaudeCodeProvider().createSession(
      sessionOptions,
      onEvent,
      interfacePort,
    ),
  field,
  fits,
  terminalPayload,
  CLI_MESSAGE_TYPES,
  ASK_TOOL,
});
