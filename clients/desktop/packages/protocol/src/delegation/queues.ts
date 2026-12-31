export const DEFAULT_DELEGATION_QUEUE_ID = 'default';

export const AGENT_DELEGATION_PHASES = [
  'queued',
  'starting',
  'running',
  'idle',
] as const;

export type AgentDelegationPhase = (typeof AGENT_DELEGATION_PHASES)[number];

export const DELEGATION_IF_BUSY_VALUES = ['queue', 'reject'] as const;

export type DelegationIfBusy = (typeof DELEGATION_IF_BUSY_VALUES)[number];

export interface AgentDelegationQueueState {
  readonly id: string;
  readonly name: string;
  readonly position?: number;
  readonly waitingFor?: 'queue' | 'app' | 'slot';
  readonly running?: number;
  readonly waiting?: number;
  readonly limit?: number;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= limit &&
    Array.from(value).every((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && (code < 127 || code > 159);
    })
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isAgentDelegationPhase(
  value: unknown,
): value is AgentDelegationPhase {
  return (
    typeof value === 'string' &&
    AGENT_DELEGATION_PHASES.some((phase) => phase === value)
  );
}

export function isAgentDelegationQueueState(
  value: unknown,
): value is AgentDelegationQueueState {
  return (
    plainRecord(value) &&
    nonEmptyText(value.id, 256) &&
    nonEmptyText(value.name, 64) &&
    (value.position === undefined || isPositiveSafeInteger(value.position)) &&
    (value.waitingFor === undefined ||
      value.waitingFor === 'queue' ||
      value.waitingFor === 'app' ||
      value.waitingFor === 'slot') &&
    (value.running === undefined || isNonNegativeSafeInteger(value.running)) &&
    (value.waiting === undefined || isNonNegativeSafeInteger(value.waiting)) &&
    (value.limit === undefined || isPositiveSafeInteger(value.limit))
  );
}
