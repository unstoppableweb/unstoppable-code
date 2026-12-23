import {
  WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX,
  WorkerAgentClaudeWorkerApprovalCheckRequestSchema,
  WorkerAgentClaudeWorkerApprovalOpenRequestSchema,
  type WorkerAgentClaudeWorkerApprovalAllowance,
} from '@canopy/protocol/canopy-core';

import {
  AgentHostRequestRefusedError,
  type AgentHostRequestBroker,
} from './broker';

/*
 * Claude worker tool approvals (CAN-9909 B2): the approval leg of a Claude
 * worker core-daemon runs. Each tool call the worker's PreToolUse hook
 * reports goes to the owning desktop over `worker.agent.hostRequests`, where
 * the shared approval service decides it on an unattended session (no
 * window: a check that would prompt is denied). Nothing here evaluates
 * policy. The daemon's Claude worker runner opens a session per launch.
 *
 * Fail closed throughout: a call the owner did not answer `allow` to is
 * denied, whether it was refused, unknown, malformed, withdrawn, timed out,
 * raised to an owner that did not opt in, or raised after its session or
 * this port closed. `decide` never rejects.
 *
 * When no one can answer (CAN-10779), a call is denied with
 * `approval_unavailable`: its session's owner left, the port closed, or the
 * check found no owner or passed its deadline. With no owner at open, the
 * launch fails instead: its model policy check needs the owner too.
 */

/** How long opening or closing a session waits for the owner. */
const OPEN_DEADLINE_MS = 10_000;
/** How long one tool check waits for the owner before it is denied. */
const CHECK_DEADLINE_MS = 30_000;

/** The denial for a call no owner allowed; never carries owner or tool text. */
export const CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE =
  'Approval check failed; denied by default.';
/** The denial for a call made after its session closed. */
export const CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE =
  'Approval session is unavailable.';
/** The denial for a tool call the channel cannot carry. */
export const CLAUDE_WORKER_APPROVAL_UNREADABLE_MESSAGE =
  'Invalid tool name or input.';

/** Why a call was denied when no one could answer its approval check. */
export const APPROVAL_UNAVAILABLE_REASON = 'approval_unavailable';
/**
 * The denial for a call no one could approve. The model reads it, so it
 * says the call didn't run and how to go on; it names no app or host.
 */
export const APPROVAL_UNAVAILABLE_MESSAGE =
  "No one can approve this tool call right now, so it didn't run. Continue without it.";

/** What one Claude worker launch's approval session is checked against. */
export interface ClaudeWorkerApprovalSessionInit {
  /** The daemon's own id for this worker launch. */
  readonly workerSessionId: string;
  readonly workspaceId?: string;
  readonly worktreeId?: string;
  /** The worker's working directory. */
  readonly cwd: string;
  readonly mode: 'ask' | 'auto' | 'full-access';
  readonly planMode: boolean;
  /** Fixed session rules, as the desktop worker service seeds them. */
  readonly allowances: readonly WorkerAgentClaudeWorkerApprovalAllowance[];
}

/** One tool call as Claude's PreToolUse hook reported it. */
export interface ClaudeWorkerToolCall {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolUseId?: string;
}

/** The decision on one tool call. */
export interface ClaudeWorkerToolDecision {
  readonly decision: 'allow' | 'deny';
  readonly message?: string;
  /** The denial also stops the worker's turn. */
  readonly stopTurn?: true;
  /** Set only on a denial because no one could answer. */
  readonly reason?: typeof APPROVAL_UNAVAILABLE_REASON;
}

export interface ClaudeWorkerApprovalSession {
  readonly workerSessionId: string;
  /** The owner's decision; any failure is a denial. Never rejects. */
  decide(
    call: ClaudeWorkerToolCall,
    signal?: AbortSignal,
  ): Promise<ClaudeWorkerToolDecision>;
  /** Closes the session here and on the owner. Idempotent; never rejects. */
  close(): Promise<void>;
}

export interface ClaudeWorkerToolApprovalPort {
  /**
   * Opens the owner's approval session for one worker launch. Rejects when
   * the owner refuses or cannot be reached: the launch must not run.
   */
  open(
    init: ClaudeWorkerApprovalSessionInit,
    signal?: AbortSignal,
  ): Promise<ClaudeWorkerApprovalSession>;
  /** Denies every later call and refuses every later open. */
  close(): void;
}

function denied(message: string): ClaudeWorkerToolDecision {
  return { decision: 'deny', message };
}

function approvalUnavailable(): ClaudeWorkerToolDecision {
  return {
    decision: 'deny',
    message: APPROVAL_UNAVAILABLE_MESSAGE,
    reason: APPROVAL_UNAVAILABLE_REASON,
  };
}

export function createClaudeWorkerToolApprovalPort(
  broker: AgentHostRequestBroker,
  options: { openDeadlineMs?: number; checkDeadlineMs?: number } = {},
): ClaudeWorkerToolApprovalPort {
  const openDeadlineMs = options.openDeadlineMs ?? OPEN_DEADLINE_MS;
  const checkDeadlineMs = options.checkDeadlineMs ?? CHECK_DEADLINE_MS;
  /**
   * Session ids opened (or opening) here and not yet closed, each with the
   * token of the open that holds it: a continuation acts only on its own
   * reservation, never on a later open of the same id.
   */
  const live = new Map<string, symbol>();
  let portClosed = false;
  /*
   * The owner a session was opened on. When that owner's subscription ends
   * or is replaced, the owner drops every session it held, so every session
   * and every request out to it ends here too: in-flight requests are
   * withdrawn (a late answer finds them settled) and later checks deny.
   */
  let epoch = 0;
  let epochAbort = new AbortController();
  const stopWatchingOwner = broker.onOwnerLost(() => {
    epoch += 1;
    const ended = epochAbort;
    epochAbort = new AbortController();
    live.clear();
    ended.abort(new Error('The desktop owner went away.'));
  });

  // The deadline is the broker's own, so the request's `deadlineAt` says
  // when this side withdraws it.
  const raiseSignal = (signal: AbortSignal | undefined): AbortSignal =>
    signal ? AbortSignal.any([signal, epochAbort.signal]) : epochAbort.signal;

  const closeOnOwner = async (workerSessionId: string): Promise<void> => {
    try {
      await broker.raise(
        { kind: 'claudeWorker.approval.close', workerSessionId },
        raiseSignal(undefined),
        { deadlineMs: openDeadlineMs },
      );
    } catch {
      // The owner drops every session when its subscription ends; a lost
      // close leaves a session no check reaches, since this side is closed.
    }
  };

  return {
    async open(init, signal): Promise<ClaudeWorkerApprovalSession> {
      if (portClosed)
        throw new AgentHostRequestRefusedError(
          CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
        );
      const request = WorkerAgentClaudeWorkerApprovalOpenRequestSchema.parse({
        kind: 'claudeWorker.approval.open',
        workerSessionId: init.workerSessionId,
        ...(init.workspaceId !== undefined
          ? { workspaceId: init.workspaceId }
          : {}),
        ...(init.worktreeId !== undefined
          ? { worktreeId: init.worktreeId }
          : {}),
        cwd: init.cwd,
        mode: init.mode,
        planMode: init.planMode,
        allowances: [...new Set(init.allowances)],
      });
      const { workerSessionId } = request;
      if (live.has(workerSessionId))
        throw new AgentHostRequestRefusedError(
          'This Claude worker approval session is already open.',
        );
      if (live.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
        throw new AgentHostRequestRefusedError(
          'Too many Claude worker approval sessions are open.',
        );
      const token = Symbol(workerSessionId);
      live.set(workerSessionId, token);
      // The owner this open goes to. A raise that waits for the first owner
      // keeps it (a first subscription ends no owner); a replaced owner
      // aborts the raise.
      const openedEpoch = epoch;
      const ours = (): boolean =>
        epoch === openedEpoch && live.get(workerSessionId) === token;
      try {
        const result = await broker.raise(request, raiseSignal(signal), {
          deadlineMs: openDeadlineMs,
        });
        if (result.status === 'failure')
          throw new AgentHostRequestRefusedError(result.message);
        if (result.status !== 'claudeWorker.approval.opened')
          throw new AgentHostRequestRefusedError(
            `The desktop owner answered with an unexpected ${result.status} result.`,
          );
        // Settled, then cancelled, closed or orphaned before it got here.
        signal?.throwIfAborted();
        // The owner went away after answering, or the port closed: the
        // session it opened is gone, and a later open of the id is not ours.
        if (portClosed || !ours())
          throw new AgentHostRequestRefusedError(
            CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
          );
      } catch (error) {
        if (ours()) {
          live.delete(workerSessionId);
          // The owner may have opened it before the answer was lost.
          void closeOnOwner(workerSessionId);
        }
        throw error;
      }

      let closed = false;
      // The owner went away, or the port closed: no one can answer now.
      const unanswerable = (): boolean => portClosed || !ours();
      return {
        workerSessionId,
        async decide(call, callSignal): Promise<ClaudeWorkerToolDecision> {
          if (closed) return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
          if (unanswerable()) return approvalUnavailable();
          let parsed: ReturnType<
            typeof WorkerAgentClaudeWorkerApprovalCheckRequestSchema.safeParse
          >;
          try {
            parsed =
              WorkerAgentClaudeWorkerApprovalCheckRequestSchema.safeParse({
                kind: 'claudeWorker.approval.check',
                workerSessionId,
                toolName: call.toolName,
                toolInput: call.toolInput,
                ...(call.toolUseId !== undefined
                  ? { toolUseId: call.toolUseId }
                  : {}),
              });
          } catch {
            // An input that throws while it is read (a hostile getter).
            return denied(CLAUDE_WORKER_APPROVAL_UNREADABLE_MESSAGE);
          }
          if (!parsed.success)
            return denied(CLAUDE_WORKER_APPROVAL_UNREADABLE_MESSAGE);
          try {
            const result = await broker.raise(
              parsed.data,
              raiseSignal(callSignal),
              { deadlineMs: checkDeadlineMs },
            );
            // An answer that settled after the call was cancelled, or after
            // its session or owner went away, allows nothing.
            if (callSignal?.aborted)
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            if (closed) return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
            if (unanswerable()) return approvalUnavailable();
            if (result.status !== 'claudeWorker.approval.decision')
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            if (result.decision !== 'allow')
              return {
                decision: 'deny',
                message:
                  result.message ?? CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
                ...(result.stopTurn ? { stopTurn: true } : {}),
              };
            return { decision: 'allow' };
          } catch {
            // An owner's answer, even a refusal, resolves the raise; it
            // rejects only when no owner could take it (none there, the
            // owner left, the deadline passed, or too many requests wait)
            // or the call was withdrawn.
            if (callSignal?.aborted)
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            if (closed) return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
            return approvalUnavailable();
          }
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          // A session the owner already dropped, or a later open of the
          // id, is not this handle's to close.
          if (!ours()) return;
          live.delete(workerSessionId);
          await closeOnOwner(workerSessionId);
        },
      };
    },
    close(): void {
      portClosed = true;
      live.clear();
      stopWatchingOwner();
    },
  };
}
