import type { ApprovalMode } from '@canopy/desktop-shared/types';
import type { WorkerAgentTurnOutcome } from '@canopy/protocol/canopy-core';
import type { ChatTurnRootAcceptanceResult } from '@canopy/core-runtime/node/agent/session';

/** What every gate and route call takes: ids only, never a host object. */
export interface TurnServingRef {
  readonly turnRunId: string;
  readonly scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly userMessageId: string;
}

/**
 * A gate's answer. `stale`: what the session was narrowed to may be out of
 * date, so the worker reads it again and narrows before passing the gates
 * again; anything a gate cannot vouch for is `refuse`.
 */
export type TurnGateAnswer =
  | { readonly kind: 'pass' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'refuse'; readonly reason: string };

/**
 * The core's pre-send gates for a served turn (CAN-6995 S1b-2c, W14 G): one
 * named set, composed once at startup by the serving host, evaluated
 * synchronously in the tick the worker sends. App Advisor's
 * `chatPairingAuthorized` and the wake verdict join with 2c-2b.
 */
export interface TurnGatePort {
  /**
   * The approval the session was last narrowed to is still current: the
   * approval revision is the one sampled before that read, and the chat's
   * live mode bounds it no further. `stale` when either moved.
   */
  approvalStillCurrent(
    ref: TurnServingRef,
    read: {
      readonly revisionBeforeRead: number;
      readonly chatApprovalMode: ApprovalMode;
    },
  ): TurnGateAnswer;
  /**
   * The chat's session still follows the current organization policy and AI
   * gateway. `stale` when one changed since it was acquired: the worker
   * acquires a session again (CAN-9961).
   */
  sessionRouteCurrent(ref: TurnServingRef): TurnGateAnswer;
  /** The Pipeline Editor chat still runs this turn (Phase 01f3). */
  pipelineEditorTurnCurrent(ref: TurnServingRef): TurnGateAnswer;
}

/**
 * One served run's route lifecycle, bound to that run's state when the
 * worker takes it, so a session route kept after the run settles still
 * reaches it (W14 G1, R11).
 */
export interface TurnRunRoute {
  /** Waits for the run's committed transcript, then accepts a revival root. */
  readonly acceptTurnRoot: (
    turnUserMessageId: string,
  ) => Promise<ChatTurnRootAcceptanceResult>;
  /** The run's transcript commit tail. */
  readonly drainEventsBeforeRemoval: () => Promise<void>;
  /** The route was removed. */
  readonly onRemoved: () => void;
  /**
   * The run moved to a new session before its send: a policy or AI gateway
   * change retired the first one (CAN-9961).
   */
  readonly sessionReplaced: () => void;
  /**
   * The run failed before its provider send. The error goes to the handle
   * that began the run and stays in process (E1).
   */
  readonly failedBeforeSend: (error: unknown) => void;
  /** The worker's settle for this run, so the host can end it as a staged run ends. */
  readonly adoptSettle: (
    settle: (outcome: WorkerAgentTurnOutcome) => void,
  ) => void;
}

/** Served runs' route state, per run (W14 R11). */
export interface TurnRouteLifecyclePort {
  /** Binds the run's route; throws while the run is unknown. */
  readonly forRun: (turnRunId: string) => TurnRunRoute;
}

/**
 * Samples the approval revision before the read begins (W14 G2), so a change
 * made while the read is in flight is seen by the gate.
 */
export async function sampleRevisionThenRead<Read extends object>(
  revision: () => number,
  read: () => Promise<Read>,
): Promise<Read & { revisionBeforeRead: number }> {
  const revisionBeforeRead = revision();
  return { ...(await read()), revisionBeforeRead };
}

export class TurnGateRefusedError extends Error {
  constructor(
    readonly gate: keyof TurnGatePort,
    readonly reason: string,
  ) {
    super(`The turn was not sent: ${reason}`);
    this.name = 'TurnGateRefusedError';
  }
}

function isGateAnswer(value: unknown): value is TurnGateAnswer {
  if (typeof value !== 'object' || value === null || !('kind' in value))
    return false;
  return (
    value.kind === 'pass' || value.kind === 'stale' || value.kind === 'refuse'
  );
}

/**
 * One gate, failing closed: a missing port, a throw or an answer outside
 * {@link TurnGateAnswer} refuses the send.
 */
export function evaluateTurnGate(
  port: TurnGatePort | undefined,
  gate: keyof TurnGatePort,
  ask: (port: TurnGatePort) => unknown,
): Exclude<TurnGateAnswer, { kind: 'refuse' }> {
  if (port === undefined)
    throw new TurnGateRefusedError(gate, 'its gate is not composed');
  let answer: unknown;
  try {
    answer = ask(port);
  } catch {
    throw new TurnGateRefusedError(gate, 'its gate failed');
  }
  if (!isGateAnswer(answer))
    throw new TurnGateRefusedError(gate, 'its gate gave no answer');
  if (answer.kind === 'refuse')
    throw new TurnGateRefusedError(gate, answer.reason);
  return answer;
}
