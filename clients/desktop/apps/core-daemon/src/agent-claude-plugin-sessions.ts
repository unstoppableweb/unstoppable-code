import {
  bindClaudeBotTools,
  ordinaryTurnStarter,
} from './agent-claude-bot-tools';
import type { Options as QueryOptions } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentProvider,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { isPluginFreeClaudeTurn } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  createPluginCapableSession,
  PluginCapableListRefusedError,
  validatePluginCapableList,
  type PluginCapableSessionIsolation,
} from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-capable-session';
import type { PluginFreeCanopyRoute } from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import type {
  DaemonAgentHostServeOptions,
  DaemonAgentTurnWaits,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type { CanopyToolServerRegistration } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { DaemonClaudeHostTurn } from './agent-claude-host-ports';
import type { DaemonApprovalTurn } from './agent-claude-turn-approvals';
import {
  DAEMON_CLAUDE_CHAT_BUSY,
  DAEMON_CLAUDE_HOST_STOPPED,
  DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS,
  DAEMON_CLAUDE_TEARDOWN_WAIT_MS,
  daemonClaudeHarnessShared as shared,
  questionAnswers,
  type DaemonClaudeBoundSession,
  type DaemonClaudeTurnHarnessOptions,
} from './agent-claude-turn-harness';

/*
 * The daemon's long-lived, plugin-capable Claude sessions (CAN-9909 L3).
 * Unlike the plugin-free turn harness, which opens one Claude session per
 * turn with no plugins, a chat here keeps one session alive across turns,
 * loading an explicit plugin list the daemon validated
 * (plugin-capable-session.ts). The safety posture is the harness's own, and
 * shared with it: the same process-wide ports, the same Bot gate and
 * approval check for the turn running, no permission skip,
 * every tool check fails closed, and the same teardown deadline that stops
 * every Claude turn when a session does not end in time.
 *
 * A session holds its chat's slot (the harness's), so a plugin-free turn and
 * a plugin-capable session never share a chat. It ends, and frees the slot,
 * when a turn fails, is cancelled or aborts, when the chat's plugins or
 * launch settings change, after `idleMs` without a turn, when its plugins
 * are no longer admitted, and when the agent host stops (`signal`).
 * `close()` resolves only once every session's teardown has finished (each
 * bounded by the teardown deadline), so the host's exit never outruns a CLI.
 */

/** How long a session waits for its chat's next turn before it ends. */
export const DAEMON_CLAUDE_PLUGIN_SESSION_IDLE_MS = 10 * 60_000;

/** Why a turn is refused when its chat's plugin list is not admitted. */
export const DAEMON_CLAUDE_PLUGINS_REFUSED =
  "This chat's plugins can't be loaded on the daemon agent host.";

type ClaudeHarness = NonNullable<DaemonAgentHostServeOptions['claudeHarness']>;
type RunInput = Omit<Parameters<ClaudeHarness['run']>[0], 'isolation'>;
type Outcome = Awaited<ReturnType<ClaudeHarness['run']>>;
type AgentSession = ReturnType<AgentProvider['createSession']>;

export interface DaemonClaudePluginSessionsOptions extends DaemonClaudeTurnHarnessOptions {
  /** The directories admitted plugins must resolve inside. */
  readonly pluginRoots: readonly string[];
  /** The agent host's life: once it aborts, every session ends. */
  readonly signal: AbortSignal;
  /** Tests only: a shorter idle timeout than the production one. */
  readonly idleMs?: number;
}

export interface DaemonClaudePluginSessions {
  /**
   * Before the turn is ready: admits `plugins` (untrusted `{ id, path }`
   * entries) and takes or keeps the chat's slot. Null, or why the turn is
   * refused.
   */
  prepare(
    params: WorkerAgentTurnRunParams,
    plugins: unknown,
    signal: AbortSignal,
  ): Promise<string | null>;
  /** Runs a prepared turn on its chat's session. */
  run(input: RunInput): Promise<Outcome>;
  /** True while the chat holds a session. */
  holds(params: Pick<WorkerAgentTurnRunParams, 'scope'>): boolean;
  /**
   * Ends the chat's idle session, if any (its plugins were removed), and
   * resolves once it is gone. A session with a turn prepared or running is
   * kept: the refusal says the chat is busy.
   */
  release(
    params: Pick<WorkerAgentTurnRunParams, 'scope'>,
  ): Promise<string | null>;
  /**
   * Ends every session; one promise for every call, resolved once each
   * session's teardown (bounded by the teardown deadline) has finished.
   */
  close(): Promise<void>;
}

interface CurrentTurn {
  readonly host: DaemonClaudeHostTurn;
  readonly waits: DaemonAgentTurnWaits | undefined;
  readonly signal: AbortSignal;
  readonly onEvent: (data: unknown) => void;
  readonly settle: (outcome: Outcome) => void;
  /** This turn as its approval requests name it (CAN-10760 R7a). */
  readonly approvals: DaemonApprovalTurn;
}

interface HeldSession {
  readonly chatKey: string;
  readonly isolation: PluginCapableSessionIsolation;
  readonly slot: Promise<boolean>;
  readonly free: (tornDown: boolean) => void;
  /** Ends the route and every callback bound to this session. */
  readonly ended: AbortController;
  /** The turn prepared to run next, by run id. */
  prepared: string | undefined;
  /** Removes the prepared turn's abort listener. */
  unlistenPrepared: (() => void) | undefined;
  /**
   * A turn `run` consumed, from then until its outcome: before it is
   * `current` (across its cwd and preferences reads) it is still busy.
   */
  running: boolean;
  current: CurrentTurn | undefined;
  lastHost: DaemonClaudeHostTurn | undefined;
  preferences: PreferencesData | undefined;
  agent: AgentSession | undefined;
  /** The launch settings the live agent was created with. */
  config: string | undefined;
  /** The CLI's session id, once a turn reported it. */
  providerSessionId: string | undefined;
  registration: CanopyToolServerRegistration | undefined;
  idle: ReturnType<typeof setTimeout> | undefined;
  /** The old agent's teardown when a turn changed the launch settings. */
  agentEnding: Promise<boolean> | undefined;
  closing: Promise<void> | undefined;
}

function chatKeyOf(params: Pick<WorkerAgentTurnRunParams, 'scope'>): string {
  return JSON.stringify(params.scope);
}

export function createDaemonClaudePluginSessions(
  options: DaemonClaudePluginSessionsOptions,
): DaemonClaudePluginSessions {
  const teardownMs =
    options.deadlines?.teardownMs ?? DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS;
  const waitMs = options.deadlines?.waitMs ?? DAEMON_CLAUDE_TEARDOWN_WAIT_MS;
  const idleMs = options.idleMs ?? DAEMON_CLAUDE_PLUGIN_SESSION_IDLE_MS;
  const sessions = new Map<string, HeldSession>();
  const prepared = new Map<string, HeldSession>();
  /** Teardowns still running, including sessions already off the map. */
  const closings = new Set<Promise<void>>();
  let closed = options.signal.aborted;
  let closedAll: Promise<void> | undefined;

  /** Destroys the live agent, within the teardown deadline; true in time. */
  const endAgent = (held: HeldSession): Promise<boolean> => {
    const agent = held.agent;
    held.agent = undefined;
    held.config = undefined;
    held.providerSessionId = undefined;
    const teardown = agent
      ? Promise.resolve()
          .then(() => agent.destroy())
          .catch(() => undefined)
      : undefined;
    return shared.tornDownBy(teardown, teardownMs);
  };

  /** Holds `close()` until `teardown` settles. */
  const track = <T>(teardown: Promise<T>): Promise<T> => {
    const settled = teardown.then(() => undefined);
    closings.add(settled);
    void settled.finally(() => closings.delete(settled));
    return teardown;
  };

  /** True while the session has a turn prepared, consumed or running. */
  const busy = (held: HeldSession): boolean =>
    held.prepared !== undefined || held.running || held.current !== undefined;

  /**
   * Ends the session and frees the chat's slot once its agent is gone,
   * including an old agent a launch-setting change is still tearing down.
   */
  const end = (held: HeldSession): Promise<void> => {
    if (held.closing) return held.closing;
    clearTimeout(held.idle);
    held.idle = undefined;
    if (sessions.get(held.chatKey) === held) sessions.delete(held.chatKey);
    if (held.prepared !== undefined) prepared.delete(held.prepared);
    held.prepared = undefined;
    held.unlistenPrepared?.();
    held.unlistenPrepared = undefined;
    held.current?.settle('failed');
    held.current = undefined;
    held.ended.abort();
    held.registration?.close();
    held.registration = undefined;
    const ending = held.agentEnding ?? Promise.resolve(true);
    const closing = track(
      Promise.all([ending, endAgent(held)]).then(([before, now]) =>
        held.free(before && now),
      ),
    );
    held.closing = closing;
    return closing;
  };

  /** An idle session ends after `idleMs`, unless a turn takes it first. */
  const armIdle = (held: HeldSession): void => {
    clearTimeout(held.idle);
    held.idle = undefined;
    if (closed || held.closing || busy(held)) return;
    held.idle = setTimeout(() => void end(held), idleMs);
    held.idle.unref?.();
  };

  // Synchronous on the first call: no session survives it, and every call
  // (the host's abort listener and its exit) awaits the same teardowns.
  const close = (): Promise<void> => {
    closed = true;
    if (closedAll) return closedAll;
    for (const held of [...sessions.values()]) void end(held);
    closedAll = Promise.all([...closings]).then(() => undefined);
    return closedAll;
  };
  options.signal.addEventListener('abort', () => void close(), { once: true });

  /** A new session record that owns the chat's slot. */
  const hold = (
    chatKey: string,
    isolation: PluginCapableSessionIsolation,
  ): HeldSession => {
    let free: (tornDown: boolean) => void = () => undefined;
    const slot = new Promise<boolean>((done) => {
      free = done;
    });
    shared.chatSlots.set(chatKey, slot);
    void slot.then(() => {
      if (shared.chatSlots.get(chatKey) === slot)
        shared.chatSlots.delete(chatKey);
    });
    const held: HeldSession = {
      chatKey,
      isolation,
      slot,
      free,
      ended: new AbortController(),
      prepared: undefined,
      unlistenPrepared: undefined,
      running: false,
      current: undefined,
      lastHost: undefined,
      preferences: undefined,
      agent: undefined,
      config: undefined,
      providerSessionId: undefined,
      registration: undefined,
      idle: undefined,
      agentEnding: undefined,
      closing: undefined,
    };
    sessions.set(chatKey, held);
    return held;
  };

  return {
    async prepare(params, plugins, signal) {
      const refusal = shared.commandRefusal(params, options.agentCustody);
      if (refusal) return refusal;
      if (closed || shared.harnessStopped()) return DAEMON_CLAUDE_HOST_STOPPED;
      const chatKey = chatKeyOf(params);
      let list: Awaited<ReturnType<typeof validatePluginCapableList>>;
      try {
        list = await validatePluginCapableList(plugins, options.pluginRoots);
      } catch (error) {
        if (!(error instanceof PluginCapableListRefusedError)) throw error;
        // Any refused list for the chat ends its session, even mid-turn
        // (that turn fails): the plugins it loaded may no longer be
        // admissible, so it fails closed rather than finishing on them.
        const stale = sessions.get(chatKey);
        if (stale) void end(stale);
        return DAEMON_CLAUDE_PLUGINS_REFUSED;
      }
      if (closed || shared.harnessStopped()) return DAEMON_CLAUDE_HOST_STOPPED;
      if (signal.aborted) return DAEMON_CLAUDE_CHAT_BUSY;
      let held = sessions.get(chatKey);
      if (held && busy(held)) return DAEMON_CLAUDE_CHAT_BUSY;
      // Another plugin list: that session ends first.
      if (held && held.isolation.plugins.digest !== list.digest) {
        await end(held);
        held = undefined;
      }
      if (!held) {
        const previous = shared.chatSlots.get(chatKey);
        const tornDown = previous
          ? await shared.untilAborted(() => previous, signal, waitMs)
          : true;
        if (closed || shared.harnessStopped() || tornDown === false)
          return DAEMON_CLAUDE_HOST_STOPPED;
        const current = shared.chatSlots.get(chatKey);
        if (
          tornDown === null ||
          signal.aborted ||
          (current !== undefined && current !== previous) ||
          sessions.has(chatKey) ||
          prepared.has(params.turnRunId)
        )
          return DAEMON_CLAUDE_CHAT_BUSY;
        held = hold(chatKey, createPluginCapableSession(list));
      }
      if (prepared.has(params.turnRunId)) return DAEMON_CLAUDE_CHAT_BUSY;
      clearTimeout(held.idle);
      held.idle = undefined;
      held.prepared = params.turnRunId;
      prepared.set(params.turnRunId, held);
      const taken = held;
      // A turn that ends before it runs leaves an idle session idle (its
      // idle timer armed again), and ends one that never started an agent.
      const unprepare = (): void => {
        taken.unlistenPrepared = undefined;
        if (prepared.get(params.turnRunId) !== taken) return;
        prepared.delete(params.turnRunId);
        taken.prepared = undefined;
        if (!taken.agent) void end(taken);
        else armIdle(taken);
      };
      signal.addEventListener('abort', unprepare, { once: true });
      taken.unlistenPrepared = (): void =>
        signal.removeEventListener('abort', unprepare);
      return null;
    },

    async run({
      params,
      session,
      claudeRouting,
      signal,
      emit,
      accepted,
      bindSteering,
      waits,
    }) {
      const held = prepared.get(params.turnRunId);
      if (!held || held.prepared !== params.turnRunId) return 'failed';
      prepared.delete(params.turnRunId);
      held.prepared = undefined;
      held.running = true;
      // The turn is consumed: its prepare-time listener and any idle timer
      // no longer apply.
      held.unlistenPrepared?.();
      held.unlistenPrepared = undefined;
      clearTimeout(held.idle);
      held.idle = undefined;
      const { launch } = params;
      const resumed = held.agent ? held.providerSessionId : undefined;
      const sessionMatches = (id: string | null): boolean =>
        id === null || (resumed !== undefined && id === resumed);
      // The harness's narrow shape; a later turn may name this session.
      if (
        closed ||
        !launch ||
        !claudeRouting ||
        !isPluginFreeClaudeTurn(params) ||
        !sessionMatches(session.providerSessionId) ||
        !sessionMatches(launch.session.providerSessionId) ||
        launch.session.reconstructionSeedId !== null ||
        launch.session.fork !== null ||
        launch.mode.planMode === true ||
        launch.prompt.blocks.some((block) => block.type !== 'text')
      ) {
        held.running = false;
        void end(held);
        return 'failed';
      }
      let outcome: Outcome = 'failed';
      try {
        outcome = await runTurn(held);
      } catch {
        outcome = 'failed';
      }
      held.running = false;
      if (outcome === 'completed' && !held.closing && !closed) {
        // Not while the chat's next turn is already prepared or running:
        // that turn arms the timer when it ends.
        armIdle(held);
      } else {
        // The outcome is reported now; the slot frees once the agent ends.
        void end(held);
      }
      return outcome;

      async function runTurn(owner: HeldSession): Promise<Outcome> {
        if (!launch || !claudeRouting) return 'failed';
        const cwd = await shared.untilAborted(
          () =>
            options
              .resolveCwd(params.scope, launch.cwdRootId)
              .then((root) => verifiedCwd(root)),
          signal,
        );
        if (!cwd || signal.aborted) return 'failed';
        const read = await shared.untilAborted(
          () => options.readPreferences(),
          signal,
        );
        if (!read || signal.aborted || owner.closing) return 'failed';
        const model = params.model ?? launch.model.selectedModelId;
        const instructions = launch.instructions;
        // CAN-10760 R7a: Full Access never skips the approval check here
        // either, nor after a live change (`createSession`).
        const approvalMode = shared.sessionApprovalMode(
          launch.approval.mode,
          options.approvals,
        );
        const config = JSON.stringify([
          cwd,
          model,
          launch.model.thinkingLevel,
          approvalMode,
          instructions.systemPromptAppend,
          instructions.globalInstructionsBlock,
          // A Claude account switch or a new user credential: the live CLI
          // keeps the login it was spawned with, so a fresh one starts.
          launch.routing?.nativeAccountChangedAtMs ?? null,
          launch.routing?.userCredential ?? null,
        ]);
        // Other launch settings: the old agent ends before a new one starts.
        // Its teardown is the session's until it settles, so `end()` and
        // `close()` wait for it as for any other.
        if (owner.agent && owner.config !== config) {
          owner.registration?.close();
          owner.registration = undefined;
          const ending = track(endAgent(owner));
          owner.agentEnding = ending;
          const inTime = await ending;
          // Missed the deadline: the teardown stays the session's, so
          // `end()` frees the slot as not torn down.
          if (!inTime) return 'failed';
          if (owner.agentEnding === ending) owner.agentEnding = undefined;
        }
        if (shared.harnessStopped() || owner.closing) return 'failed';
        const turns = shared.installOnce(options);
        const host: DaemonClaudeHostTurn = {
          routing: claudeRouting,
          owner: { kind: 'personal' },
          nativeAuthenticated: true,
          modelPermitted: true,
          localMemoryEnabled: false,
          botModeToolRefusal: bindClaudeBotTools(
            params.scope,
            options.checkBotTool,
            AbortSignal.any([signal, owner.ended.signal]),
            () =>
              owner.current?.host === host &&
              !owner.closing &&
              !shared.harnessStopped(),
            () => {
              const server = asks();
              return server === undefined
                ? undefined
                : `mcp__${server}__${shared.ASK_TOOL}`;
            },
            ordinaryTurnStarter(options, params.scope, launch.prompt.messageId),
            options.agentCustody,
          ),
        };
        owner.lastHost = host;
        owner.preferences = { ...read, promptSuggestionsEnabled: false };
        // The bound turn's server while its question waits are bound.
        function asks(): string | undefined {
          const turn = owner.current;
          return turn?.waits &&
            !turn.signal.aborted &&
            !owner.ended.signal.aborted
            ? options.toolsNamespace
            : undefined;
        }
        if (!owner.registration) {
          // One route for the session's life; its questions go to the
          // turn running then, and none is asked between turns.
          owner.registration = options.routes.register(owner.ended.signal, {
            requestUserAnswers: (questions, answerOptions) => {
              const turnWaits = owner.current?.waits;
              return turnWaits
                ? questionAnswers(turnWaits)(questions, answerOptions)
                : Promise.reject(new Error('Dismissed.'));
            },
          });
        }
        const registration = owner.registration;
        const route: PluginFreeCanopyRoute = {
          serverName: options.toolsNamespace,
          type: 'http',
          url: registration.url,
          headers: { Authorization: registration.authorization },
        };
        // One binding for the session's life: callbacks from the CLI read
        // the turn running when they arrive, never the one that started it.
        const bound: DaemonClaudeBoundSession = {
          agentCustody: options.agentCustody,
          route,
          get host(): DaemonClaudeHostTurn {
            return owner.current?.host ?? owner.lastHost ?? host;
          },
          get preferences(): PreferencesData {
            return owner.preferences ?? read;
          },
          isolate: (sdk: QueryOptions): QueryOptions => ({
            ...sdk,
            ...owner.isolation.tools.isolateSdkOptions(sdk, route),
          }),
          // Admission refuses a plan-mode launch, so no attempt runs in it.
          planMode: false,
          asks,
          ...(options.approvals && {
            approvals: {
              port: options.approvals,
              turn: () =>
                owner.closing ? undefined : owner.current?.approvals,
              cwd,
            },
          }),
        };
        const sessionOptions: AgentSessionOptions = {
          cwd,
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
          chatId: params.scope.chatId,
          providerType: 'claude',
          executionHarness: 'claude',
          assistantMode: 'default',
          approvalMode,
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
          // The plugins load at the SDK attempt, from the admitted list.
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
        bindSteering?.({
          target: () => owner.agent?.getSteeringTarget?.(),
          steer: ({ text, attemptId, userMessageId, target }) => {
            const refusal = shared.refusedSteer(
              text,
              attemptId,
              options.agentCustody,
            );
            if (refusal) return Promise.resolve(refusal);
            const submit = owner.agent?.submitSteeringInput?.bind(owner.agent);
            if (!submit) return Promise.reject(new Error('No session.'));
            return submit(text, attemptId, userMessageId, target);
          },
          withdraw: (attemptId) =>
            owner.agent?.withdrawSteeringInput?.(attemptId) ??
            Promise.resolve({ kind: 'unsupported', attemptId }),
        });
        const text = shared.promptText(params);
        return turns.run(bound, () =>
          runInAgentWorker(
            { kind: 'turn', runId: params.turnRunId },
            () =>
              new Promise<Outcome>((resolve) => {
                let taken = false;
                let frames = 0;
                let open = true;
                const over = new AbortController();
                const unlisten = (): void =>
                  signal.removeEventListener('abort', cancel);
                const settle = (result: Outcome): void => {
                  if (!open) return;
                  open = false;
                  unlisten();
                  if (owner.current === turn) owner.current = undefined;
                  over.abort();
                  resolve(result);
                };
                const onEvent = (data: unknown): void => {
                  if (!open) return;
                  const type = shared.field(data, 'type');
                  const sessionId = shared.field(data, 'session_id');
                  if (
                    !taken &&
                    shared.CLI_MESSAGE_TYPES.has(String(type)) &&
                    typeof sessionId === 'string'
                  ) {
                    taken = true;
                    owner.providerSessionId = sessionId;
                    accepted();
                  }
                  const terminal =
                    type === 'result' &&
                    shared.field(data, 'parent_tool_use_id') == null;
                  const completed =
                    frames > 0 &&
                    shared.field(data, 'subtype') === 'success' &&
                    shared.field(data, 'is_error') !== true;
                  if (taken && (terminal || shared.fits(data))) {
                    frames += 1;
                    emit({
                      kind: 'transcript',
                      terminal,
                      payload: terminal ? shared.terminalPayload(data) : data,
                    });
                  }
                  const steering = taken
                    ? owner.agent?.getSteeringCapabilities?.()
                    : undefined;
                  if (steering) emit({ kind: 'steering', ...steering });
                  if (type === 'error') settle('failed');
                  else if (terminal) settle(completed ? 'completed' : 'failed');
                };
                const turn: CurrentTurn = {
                  host,
                  waits,
                  signal,
                  onEvent,
                  settle,
                  approvals: {
                    turnRunId: params.turnRunId,
                    signal: over.signal,
                  },
                };
                // A cancel ends the turn and its session (the CLI may still
                // be mid-tool); the next turn starts a fresh one.
                function cancel(): void {
                  settle('failed');
                  void end(owner);
                }
                if (signal.aborted || shared.harnessStopped() || owner.closing)
                  return settle('failed');
                signal.addEventListener('abort', cancel, { once: true });
                owner.current = turn;
                if (!owner.agent) {
                  owner.agent = shared.createSession(
                    sessionOptions,
                    (data) => owner.current?.onEvent(data),
                    options.approvals,
                  );
                  owner.config = config;
                }
                owner.agent.sendMessage(text, {
                  userMessageId: launch.prompt.messageId,
                  userInitiatedTurn: true,
                });
              }),
          ),
        );
      }
    },

    holds: (params) => sessions.has(chatKeyOf(params)),

    release: async (params) => {
      const held = sessions.get(chatKeyOf(params));
      if (!held) return null;
      if (busy(held)) return DAEMON_CLAUDE_CHAT_BUSY;
      await end(held);
      return null;
    },

    close,
  };
}
