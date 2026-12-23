import { createDaemonSubagentRunRoute } from '../canopy-runtime/daemon-subagent-run-route';
import { isDeepStrictEqual } from 'node:util';
import type {
  WorkerAgentSubagentRunResult,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnRunResult,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { canonicalizeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import { normalizeCodexMaxConcurrentSubagents } from '@canopy/execution-engine/lib/codex-multi-agent';
import { agentRunLaunchUnavailableError } from '@canopy/core-runtime/node/agent/turns/worker-agent-runs';
import {
  type SubagentExecutionWorker,
  type TurnEventSink,
  type TurnExecutionWorker,
} from '@canopy/core-runtime/node/agent/turns';
import {
  agentSessionRuntime,
  buildSessionKey,
  type AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { beginChatTurnPreparation } from '../lib/chat-turn-preparation';
import {
  AgentRunClosedError,
  stageAgentRun,
  takeStagedAgentRun,
  type StagedAgentRun,
} from './staged-agent-run';
import { TurnHostMembersSchema } from './turn-host-members';
import {
  resolveTurnLaunch,
  type PortableTurnSessionOptions,
  type TurnLaunchHostPort,
} from './turn-launch';

/** What the worker checks a turn's launch against while it serves the staged run (CAN-6995). */
export interface TurnLaunchShadow {
  /** The session options the staged run serves. */
  readonly options: AgentSessionOptions;
  readonly port: TurnLaunchHostPort;
}

/** A turn run staged or served on this worker, by its turn run id. */
export interface ServedTurnRun {
  readonly scope: WorkerAgentTurnScope;
  readonly turnId: string;
}

const servedTurnRuns = new Map<string, ServedTurnRun>();

/** The staged or served run under that id; undefined once it settles. */
export function servedTurnRun(turnRunId: string): ServedTurnRun | undefined {
  return servedTurnRuns.get(turnRunId);
}

/** The newest staged or served run of a chat; undefined when it has none. */
export function servedTurnRunIdForChat(
  scope: WorkerAgentTurnScope,
): string | undefined {
  let found: string | undefined;
  for (const [turnRunId, run] of servedTurnRuns)
    if (
      run.scope.workspaceId === scope.workspaceId &&
      run.scope.worktreeId === scope.worktreeId &&
      run.scope.chatId === scope.chatId
    )
      found = turnRunId;
  return found;
}

/** Staged runs the worker has not taken yet, by turn run id. */
const untakenTurns = new Map<string, StagedTurn>();

/** Untaken runs a Stop already stopped; the worker never takes them. */
const stoppedTurns = new WeakSet<StagedTurn>();

/** Forget a staged run whose begin failed; a settled run forgets itself. */
export function forgetServedTurnRun(turnRunId: string): void {
  servedTurnRuns.delete(turnRunId);
  untakenTurns.delete(turnRunId);
}

/**
 * Stop a staged run the worker has not taken: its own Stop aborts it before
 * anything is sent and settles it cancelled. False once the worker took it.
 */
export async function stopUntakenTurnRun(turnRunId: string): Promise<boolean> {
  const turn = untakenTurns.get(turnRunId);
  if (!turn) return false;
  untakenTurns.delete(turnRunId);
  stoppedTurns.add(turn);
  await turn.stop();
  return true;
}

export interface StagedTurn {
  readonly run: StagedAgentRun;
  /** The run's chat and turn, so a control can address it by its id. */
  readonly served: ServedTurnRun;
  /** Set by the worker handler before it serves. */
  attach(sink: TurnEventSink): void;
  /** Resolves with the host's settlement; see turn-runs.ts. */
  readonly settlement: Promise<WorkerAgentTurnRunResult>;
  /** The exact-turn Stop, called once when the worker signal aborts. */
  stop(): Promise<void>;
  readonly shadow?: TurnLaunchShadow;
}

export interface StagedSubagent {
  readonly run: StagedAgentRun;
  readonly settlement: Promise<WorkerAgentSubagentRunResult>;
}

// The staged run is the key, so a discarded stage leaves nothing behind.
const stagedTurns = new WeakMap<StagedAgentRun, StagedTurn>();
const stagedSubagents = new WeakMap<StagedAgentRun, StagedSubagent>();

export function stageTurn(turnRunId: string, turn: StagedTurn): void {
  if (turn.run.context.runId !== turnRunId || turn.run.context.kind !== 'turn')
    throw new Error('A staged turn must use its own turn run id.');
  stageAgentRun(turn.run);
  stagedTurns.set(turn.run, turn);
  servedTurnRuns.set(turnRunId, turn.served);
  untakenTurns.set(turnRunId, turn);
  void turn.settlement.then(() => {
    if (servedTurnRuns.get(turnRunId) === turn.served)
      servedTurnRuns.delete(turnRunId);
    if (untakenTurns.get(turnRunId) === turn) untakenTurns.delete(turnRunId);
  });
}

export function stageSubagent(
  subagentRunId: string,
  subagent: StagedSubagent,
): void {
  if (
    subagent.run.context.runId !== subagentRunId ||
    subagent.run.context.kind !== 'subagent'
  )
    throw new Error('A staged subagent must use its own subagent run id.');
  stageAgentRun(subagent.run);
  stagedSubagents.set(subagent.run, subagent);
}

function isHostMember(member: string): boolean {
  return (
    member === 'appAdvisorRuntime' ||
    Object.prototype.hasOwnProperty.call(TurnHostMembersSchema.shape, member)
  );
}

/**
 * The staged options as a session served from the launch reads them: no host
 * members or unset ones, both thinking fields in one canonical model config,
 * the subagent limit normalised, and no legacy fast-mode alias.
 */
function servedView(options: AgentSessionOptions): Map<string, unknown> {
  const view = new Map<string, unknown>(
    Object.entries(options).filter(
      ([member, value]) =>
        value !== undefined &&
        !isHostMember(member) &&
        member !== 'codexFastModeEnabled',
    ),
  );
  const modelConfig = {
    ...options.modelConfig,
    ...(options.thinkingLevel !== undefined
      ? { thinkingLevel: options.thinkingLevel }
      : {}),
  };
  if (Object.keys(modelConfig).length > 0)
    view.set('modelConfig', canonicalizeAgentModelConfig(modelConfig));
  if (options.codexMaxConcurrentSubagents !== undefined)
    view.set(
      'codexMaxConcurrentSubagents',
      normalizeCodexMaxConcurrentSubagents(options.codexMaxConcurrentSubagents),
    );
  return view;
}

function differingMembers(
  staged: AgentSessionOptions,
  served: PortableTurnSessionOptions,
): string[] {
  const expected = servedView(staged);
  const actual = new Map<string, unknown>(Object.entries(served));
  return Array.from(new Set([...expected.keys(), ...actual.keys()]))
    .filter(
      (member) => !isDeepStrictEqual(expected.get(member), actual.get(member)),
    )
    .sort();
}

/**
 * Resolves the launch as a serving worker would and logs where it differs
 * from the staged run, by member name only. The staged run is served either
 * way (CAN-6995 S1b-2a).
 */
function checkLaunchShadow(
  params: WorkerAgentTurnRunParams,
  shadow: TurnLaunchShadow,
): void {
  if (!params.launch) return;
  const resolved = resolveTurnLaunch(params.launch, params, shadow.port);
  if (!resolved.ok) {
    logMainProcessWarn('[turn-worker] launch shadow mismatch', {
      turnRunId: params.turnRunId,
      unresolved: resolved.reason,
    });
    return;
  }
  const members = differingMembers(shadow.options, resolved.options);
  if (members.length > 0)
    logMainProcessWarn('[turn-worker] launch shadow mismatch', {
      turnRunId: params.turnRunId,
      members,
    });
}

function warnStopFailed(error: unknown): void {
  logMainProcessWarn('[turn-worker] The exact-turn Stop failed', error);
}

const turnExecution: TurnExecutionWorker = {
  run: async (params, signal, sink): Promise<WorkerAgentTurnRunResult> => {
    const run = takeStagedAgentRun(params.turnRunId);
    const turn = run ? stagedTurns.get(run) : undefined;
    if (!turn) {
      // Loaded on the first unstaged turn: the runtime and the serving host
      // reach modules that import turn runs, which imports this module.
      const [
        { getActiveDesktopRuntimeIfAccepting },
        { serveTurn },
        servingHost,
      ] = await Promise.all([
        import('../canopy-runtime/desktop-runtime'),
        import('./served-turn'),
        import('./turn-serving-host'),
      ]);
      const serving =
        getActiveDesktopRuntimeIfAccepting()?.chatTurnRuns.servingFor(
          params.turnRunId,
        ) ?? null;
      if (!serving) throw agentRunLaunchUnavailableError();
      const { desktopTurnServingHost } = servingHost;
      // The whole served turn runs in its worker execution, as a staged
      // run's session work does through its execute.
      return runInAgentWorker({ kind: 'turn', runId: params.turnRunId }, () =>
        serveTurn(
          params,
          serving.hostMembers,
          desktopTurnServingHost(),
          signal,
          sink,
        ),
      );
    }
    untakenTurns.delete(params.turnRunId);
    if (turn.shadow) checkLaunchShadow(params, turn.shadow);
    turn.attach(sink);
    const onAbort = (): void => {
      void turn.stop().catch(warnStopFailed);
    };
    try {
      // Stopped before the worker took it: the Stop already settled it, so
      // it is never taken and no session is acquired or resumed.
      if (stoppedTurns.has(turn)) return await turn.settlement;
      if (signal.aborted) {
        // Cancelled before serving: nothing reached a provider, so the run
        // is never taken and its expressions never run.
        await turn.stop().catch(warnStopFailed);
        return await turn.settlement;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      turn.run.take();
      return await turn.settlement;
    } finally {
      turn.run.close();
      signal.removeEventListener('abort', onAbort);
    }
  },
};

/** How often one turn may prepare its session again before it fails. */
const MAX_SESSION_PREPARATIONS_AGAIN = 3;
/** How long a preparation waits for a policy change to finish being applied. */
const POLICY_CHANGE_WAIT_MS = 10_000;

/** The turn was not sent: its organization's policy or AI gateway kept changing. */
export class SessionPolicyUnsettledError extends Error {
  constructor() {
    super(
      'Your message was not sent because your AI gateway or organization policy was changing. Send it again.',
    );
    this.name = 'SessionPolicyUnsettledError';
  }
}

/** Whether the session of this chat may follow a policy that has changed. */
export function turnSessionAwaitsNewRoute(
  scope: WorkerAgentTurnScope,
): boolean {
  return agentSessionRuntime().chatSessionAwaitsNewRoute(
    buildSessionKey(scope.workspaceId, scope.worktreeId, scope.chatId),
  );
}

/**
 * Prepares one turn's session again after a policy or AI gateway change
 * reached it before its prompt was handed over (CAN-9961). The returned call
 * waits for the change to finish, then runs `prepare`, which acquires the
 * session and applies the turn's settings to it. It is limited per turn. A
 * Stop during it throws {@link AgentRunClosedError} and nothing is sent: the
 * replaced session no longer identifies the turn to a Stop, so this holds a
 * preparation that does.
 */
export function turnSessionPreparations(run: {
  readonly scope: WorkerAgentTurnScope;
  readonly turnId: string;
  readonly ended: () => boolean;
}): <T>(prepare: () => Promise<T>) => Promise<T> {
  let left = MAX_SESSION_PREPARATIONS_AGAIN;
  return async (prepare) => {
    let endWait = (): void => undefined;
    const stopped = new Promise<boolean>((resolve) => {
      endWait = (): void => resolve(false);
    });
    const preparation = beginChatTurnPreparation({
      projectId: run.scope.workspaceId,
      worktreeId: run.scope.worktreeId,
      chatId: run.scope.chatId,
      userMessageId: run.turnId,
      onCancel: () => Promise.resolve(endWait()),
    });
    const assertLive = (): void => {
      if (preparation.cancelled || run.ended()) throw new AgentRunClosedError();
    };
    try {
      assertLive();
      if (left <= 0) throw new SessionPolicyUnsettledError();
      left -= 1;
      const settled = await Promise.race([
        agentSessionRuntime().sessionPolicyChangesSettled(
          POLICY_CHANGE_WAIT_MS,
        ),
        stopped,
      ]);
      assertLive();
      if (!settled) throw new SessionPolicyUnsettledError();
      const prepared = await prepare();
      assertLive();
      return prepared;
    } finally {
      preparation.finish();
    }
  };
}

/**
 * Every chat turn, staged or served, acquires its session and sends its prompt
 * inside `run`. Until the prompt's turn is active, that session reads as idle:
 * an idle release or a passive account change would tear it down, and the send
 * would be dropped (CAN-9954). So the turn holds its chat's session from before
 * it can acquire one until the accepted prompt activates, or the run ends.
 */
export const desktopTurnWorker: TurnExecutionWorker = {
  run: async (params, signal, sink): Promise<WorkerAgentTurnRunResult> => {
    const { workspaceId, worktreeId, chatId } = params.scope;
    const key = buildSessionKey(workspaceId, worktreeId, chatId);
    const runtime = agentSessionRuntime();
    const releaseSession = runtime.beginSessionTurnPreparation(key);
    try {
      return await turnExecution.run(params, signal, (event, local) => {
        // Reported in the same tick as the send. A provider that activates
        // inside its send keeps the hold until the run ends.
        if (event.kind === 'accepted')
          runtime.releaseSessionTurnPreparationOnActivation(
            key,
            releaseSession,
          );
        return sink(event, local);
      });
    } finally {
      releaseSession();
    }
  },
};

/**
 * A child the daemon does not serve yet runs where it always ran: its runner
 * started in Electron main, staged here (main-op-ratchet-exceptions.json).
 */
const stagedSubagentWorker: SubagentExecutionWorker = {
  run: async (params): Promise<WorkerAgentSubagentRunResult> => {
    const run = takeStagedAgentRun(params.subagentRunId);
    const subagent = run ? stagedSubagents.get(run) : undefined;
    if (!subagent) throw agentRunLaunchUnavailableError();
    // The broker's own stop path stops a subagent (CAN-4115 D13).
    subagent.run.take();
    try {
      return await subagent.settlement;
    } finally {
      subagent.run.close();
    }
  },
};

const daemonSubagentWorker = createDaemonSubagentRunRoute();

/**
 * Routed before the run starts, never after a refusal: a dispatch carrying a
 * broker reference is a child Electron main sent to the daemon
 * (daemonServesSubagent); any other is a staged one.
 */
export const desktopSubagentWorker: SubagentExecutionWorker = {
  run: (params, signal) =>
    params.delegationRef
      ? daemonSubagentWorker.run(params, signal)
      : stagedSubagentWorker.run(params, signal),
};
