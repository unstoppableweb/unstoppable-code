import { isUnknownKeyedWriteOutcome } from '@canopy/protocol/canopy-core';

import { toCanopyClientError, type CanopyClientError } from './errors';
import { CanopyOutcomeUnknownError } from './outcome';

export type AgentHostFailureKind =
  | 'unreachable'
  | 'capability_unavailable'
  | 'owner_unavailable'
  | 'launch_unavailable'
  | 'conflict'
  | 'outcome_unknown'
  | 'refused';

export interface AgentHostFailure {
  readonly kind: AgentHostFailureKind;
  readonly error: CanopyClientError;
}

export interface AgentHostFailureContext {
  readonly reached: boolean;
}

const LAUNCH_UNAVAILABLE = 'worker.agent.runLaunchUnavailable';

const isOwnerUnavailableCode = (code: string | undefined): boolean =>
  code?.endsWith('.ownerUnavailable') === true;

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

export type AgentHostRouteRecorder = (evidence: AgentHostRouteEvidence) => void;

export interface AgentHostReadAttempt {
  readonly markReached: () => void;
}

export interface AgentHostWriteAttempt extends AgentHostReadAttempt {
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
