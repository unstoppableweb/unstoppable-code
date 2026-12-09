import { isUnknownKeyedWriteOutcome } from '@canopy/protocol/canopy-core';

import { toCanopyClientError, type CanopyClientError } from './errors';
import { CanopyOutcomeUnknownError } from './outcome';

/*
 * CAN-6995 S7a: how a chat command that the agent host route sends to the
 * daemon fails. Nothing falls back in process: under the daemon route
 * Electron main holds no reader of the daemon-owned chat store, so a read
 * that never reached the daemon throws typed, unlike CAN-5541's read-once
 * rule. Once a write has left this process, a reply it can't read is an
 * unknown outcome, reconciled through its durable receipt and never sent
 * again.
 */

export type AgentHostFailureKind =
  /** No connection to the daemon was made; nothing reached it. */
  | 'unreachable'
  /** The daemon doesn't serve the operation (not composed, or unserved). */
  | 'capability_unavailable'
  /** The operation needed the app as its owner and the app was gone. */
  | 'owner_unavailable'
  /** The worker had no prepared launch for the run. */
  | 'launch_unavailable'
  /** A stale revision. */
  | 'conflict'
  /** A dispatched write whose outcome can't be confirmed. */
  | 'outcome_unknown'
  /** Any other answer from a reached daemon, kept as it was typed. */
  | 'refused';

export interface AgentHostFailure {
  readonly kind: AgentHostFailureKind;
  readonly error: CanopyClientError;
}

export interface AgentHostFailureContext {
  /** Whether the attempt connected to the daemon. */
  readonly reached: boolean;
}

const LAUNCH_UNAVAILABLE = 'worker.agent.runLaunchUnavailable';

/** Owner-request refusals carry a family code ending in `.ownerUnavailable`. */
const isOwnerUnavailableCode = (code: string | undefined): boolean =>
  code?.endsWith('.ownerUnavailable') === true;

/** What a failed attempt means for its caller and the copy it shows. */
export function classifyAgentHostFailure(
  error: unknown,
  context: AgentHostFailureContext,
): AgentHostFailure {
  if (error instanceof CanopyOutcomeUnknownError)
    return { kind: 'outcome_unknown', error };
  const typed = toCanopyClientError(error);
  if (!context.reached) return { kind: 'unreachable', error: typed };
  const { kind, code } = typed.payload;
  if (isOwnerUnavailableCode(code))
    return { kind: 'owner_unavailable', error: typed };
  if (kind === 'failed_precondition' && code === LAUNCH_UNAVAILABLE)
    return { kind: 'launch_unavailable', error: typed };
  if (kind === 'capability_unavailable')
    return { kind: 'capability_unavailable', error: typed };
  if (kind === 'conflict') return { kind: 'conflict', error: typed };
  return { kind: 'refused', error: typed };
}

export type AgentHostRoutePhase = 'started' | 'success' | 'failed';

export interface AgentHostRouteEvidence {
  readonly operation: string;
  readonly phase: AgentHostRoutePhase;
  readonly reached: boolean;
  readonly failure?: AgentHostFailureKind;
}

/** Counts each attempt and how it ended. */
export type AgentHostRouteRecorder = (evidence: AgentHostRouteEvidence) => void;

export interface AgentHostReadAttempt {
  /** The connection to the daemon is up: a failure now is the daemon's answer. */
  readonly markReached: () => void;
}

export interface AgentHostWriteAttempt extends AgentHostReadAttempt {
  /** The request has left this process: from here on a lost reply is unknown. */
  readonly markDispatched: () => void;
}

export interface AgentHostReadOptions<T> {
  readonly operation: string;
  readonly daemon: (attempt: AgentHostReadAttempt) => Promise<T>;
  readonly record?: AgentHostRouteRecorder;
}

export interface AgentHostWriteOptions<T> {
  readonly operation: string;
  readonly daemon: (attempt: AgentHostWriteAttempt) => Promise<T>;
  readonly record?: AgentHostRouteRecorder;
}

/**
 * Reads from the daemon and never anywhere else. Every failure throws typed:
 * unreachable when the daemon was never reached, otherwise as the daemon
 * answered.
 */
export async function runAgentHostRead<T>(
  options: AgentHostReadOptions<T>,
): Promise<T> {
  const { operation, record } = options;
  let reached = false;
  record?.({ operation, phase: 'started', reached });
  try {
    const result = await options.daemon({
      markReached: () => {
        reached = true;
      },
    });
    record?.({ operation, phase: 'success', reached: true });
    return result;
  } catch (error) {
    const failure = classifyAgentHostFailure(error, { reached });
    record?.({ operation, phase: 'failed', reached, failure: failure.kind });
    throw failure.error;
  }
}

/**
 * Writes through the daemon and never anywhere else. A failure before the
 * request left this process throws typed; after it, a reply the client can't
 * read, or one asking for the same key again, throws
 * {@link CanopyOutcomeUnknownError}, while a refusal the daemon returned stays
 * typed.
 */
export async function runAgentHostWrite<T>(
  options: AgentHostWriteOptions<T>,
): Promise<T> {
  const { operation, record } = options;
  let reached = false;
  let dispatched = false;
  record?.({ operation, phase: 'started', reached });
  try {
    const result = await options.daemon({
      markReached: () => {
        reached = true;
      },
      markDispatched: () => {
        reached = true;
        dispatched = true;
      },
    });
    record?.({ operation, phase: 'success', reached: true });
    return result;
  } catch (error) {
    const unknown =
      error instanceof CanopyOutcomeUnknownError ||
      (dispatched &&
        isUnknownKeyedWriteOutcome(toCanopyClientError(error).payload));
    const failure = unknown
      ? {
          kind: 'outcome_unknown' as const,
          error: new CanopyOutcomeUnknownError(),
        }
      : classifyAgentHostFailure(error, { reached });
    record?.({ operation, phase: 'failed', reached, failure: failure.kind });
    throw failure.error;
  }
}
