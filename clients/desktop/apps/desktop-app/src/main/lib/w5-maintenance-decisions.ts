import type { W5RecoveryRetryOutcome } from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import { isRecord } from './type-guards';
import type { W5Diagnosis } from './w5-maintenance-diagnosis';
import { W5MaintenanceRefusedError } from '@canopy/core-runtime/node/w5/maintenance-types';

export const W5_RESOLVABLE_RESERVATION_OPERATIONS: ReadonlySet<string> =
  new Set([
    'core.workspace.cowork.update',
    'core.workspace.hooks.update',
    'core.workspace.planDetection.update',
    'core.workspace.plugins.update',
    'core.workspace.privateMemory.update',
    'core.workspace.reorder',
    'core.workspace.repository.add',
    'core.workspace.repository.remove',
    'core.workspace.retention.update',
    'core.workspace.scripts.update',
    'core.workspace.update',
    'core.worktree.hooks.setPaused',
    'core.worktree.pipelineResults.markSeen',
    'core.worktree.reorder',
    'core.worktree.update',
  ]);

export type W5MaintenanceDecision =
  | { readonly kind: 'resolve-reservation'; readonly reservationId: string }
  | { readonly kind: 'retry-commit'; readonly commitId: number }
  | { readonly kind: 'abandon-commit'; readonly commitId: number }
  | { readonly kind: 'settle-reservation'; readonly reservationId: string };

export type W5MaintenanceDecisionResult = {
  readonly decision: W5MaintenanceDecision;
  readonly status:
    | 'resolved'
    | 'abandoned'
    | 'applied'
    | 'recovery-required'
    | 'create-abandoned';
};

export type W5MaintenanceDecisionRefusal =
  | 'log-unavailable'
  | 'invalid-state'
  | 'operation-excluded'
  | 'launch-recovery-pending'
  | 'exposure-gated';

function readDecision(value: unknown): W5MaintenanceDecision | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort().join();
  const { kind, reservationId, commitId } = value;
  if (kind === 'resolve-reservation')
    return keys === 'kind,reservationId' &&
      typeof reservationId === 'string' &&
      reservationId.length > 0
      ? Object.freeze({ kind, reservationId })
      : null;
  if (kind === 'settle-reservation')
    return keys === 'kind,reservationId' &&
      typeof reservationId === 'string' &&
      reservationId.length > 0
      ? Object.freeze({ kind, reservationId })
      : null;
  if (kind !== 'retry-commit' && kind !== 'abandon-commit') return null;
  return keys === 'commitId,kind' &&
    typeof commitId === 'number' &&
    Number.isSafeInteger(commitId) &&
    commitId > 0
    ? Object.freeze({ kind, commitId })
    : null;
}

function target(decision: W5MaintenanceDecision): string {
  return decision.kind === 'resolve-reservation' ||
    decision.kind === 'settle-reservation'
    ? `reservation:${decision.reservationId}`
    : `commit:${decision.commitId}`;
}

export function readW5MaintenanceDecisions(
  value: unknown,
): readonly W5MaintenanceDecision[] | null {
  try {
    if (!Array.isArray(value) || value.length === 0) return null;
    const decisions: W5MaintenanceDecision[] = [];
    const targets = new Set<string>();
    for (const item of value) {
      const decision = readDecision(item);
      if (!decision || targets.has(target(decision))) return null;
      targets.add(target(decision));
      decisions.push(decision);
    }
    return Object.freeze(decisions);
  } catch {
    return null;
  }
}

function releasedOperations(
  decision: W5MaintenanceDecision,
  found: W5Diagnosis['reservations'][number] | W5Diagnosis['commits'][number],
): readonly string[] {
  if (!('receiptOperations' in found)) return [found.operation];
  if (
    decision.kind !== 'abandon-commit' ||
    found.receiptOperations.length === 0
  )
    return [];
  return [found.operation, ...found.receiptOperations];
}

export function refuseW5MaintenanceDecisions(
  diagnosis: W5Diagnosis,
  decisions: readonly W5MaintenanceDecision[],
  host?: Pick<W5MaintenanceDecisionHost, 'settleCreateReservation'>,
): {
  readonly reason: W5MaintenanceDecisionRefusal;
  readonly decision?: number;
} | null {
  if (diagnosis.logIssue) return { reason: 'log-unavailable' };
  const states: Array<{ readonly state: string }> = [];
  for (let index = 0; index < decisions.length; index += 1) {
    const decision = decisions[index];
    if (!decision) return { reason: 'invalid-state', decision: index };
    if (decision.kind === 'settle-reservation') {
      const held = diagnosis.reservations.find(
        ({ reservationId }) => reservationId === decision.reservationId,
      );
      if (!held) return { reason: 'invalid-state', decision: index };
      if (held.operation !== 'core.worktree.create')
        return { reason: 'operation-excluded', decision: index };
      if (!host?.settleCreateReservation)
        return { reason: 'exposure-gated', decision: index };
      states.push(held);
      continue;
    }
    const found =
      decision.kind === 'resolve-reservation'
        ? diagnosis.reservations.find(
            ({ reservationId }) => reservationId === decision.reservationId,
          )
        : diagnosis.commits.find(
            ({ commitId }) => commitId === decision.commitId,
          );
    if (!found) return { reason: 'invalid-state', decision: index };
    const released = releasedOperations(decision, found);
    if (
      released.some(
        (operation) => !W5_RESOLVABLE_RESERVATION_OPERATIONS.has(operation),
      )
    )
      return { reason: 'operation-excluded', decision: index };
    states.push(found);
  }
  if (
    diagnosis.reservations.some(({ state }) => state === 'reserved') ||
    diagnosis.commits.some(({ state }) => state === 'committed')
  )
    return { reason: 'launch-recovery-pending' };
  const index = states.findIndex(
    (found) => found.state !== 'recovery-required',
  );
  return index < 0 ? null : { reason: 'invalid-state', decision: index };
}

export interface W5MaintenanceDecisionHost {
  resolveRecovery(reservationId: string): Promise<void>;
  retryRecoveryRequiredCommit(
    commitId: number,
  ): Promise<W5RecoveryRetryOutcome>;
  abandonRecoveryRequiredCommit(commitId: number): Promise<void>;
  settleCreateReservation?(reservationId: string): Promise<void>;
}

export async function runW5MaintenanceDecisions(
  host: W5MaintenanceDecisionHost,
  decisions: readonly W5MaintenanceDecision[],
  beforeEach: () => Promise<void>,
): Promise<{
  readonly results: readonly W5MaintenanceDecisionResult[];
  readonly failure?: { readonly error: unknown };
}> {
  const results: W5MaintenanceDecisionResult[] = [];
  for (const decision of decisions) {
    try {
      await beforeEach();
      results.push({ decision, status: await run(host, decision) });
    } catch (error) {
      return { results, failure: { error } };
    }
  }
  return { results };
}

async function run(
  host: W5MaintenanceDecisionHost,
  decision: W5MaintenanceDecision,
): Promise<W5MaintenanceDecisionResult['status']> {
  switch (decision.kind) {
    case 'resolve-reservation':
      await host.resolveRecovery(decision.reservationId);
      return 'resolved';
    case 'abandon-commit':
      await host.abandonRecoveryRequiredCommit(decision.commitId);
      return 'abandoned';
    case 'retry-commit':
      return (await host.retryRecoveryRequiredCommit(decision.commitId)).status;
    case 'settle-reservation':
      if (!host.settleCreateReservation)
        throw new W5MaintenanceRefusedError('exposure-gated');
      await host.settleCreateReservation(decision.reservationId);
      return 'create-abandoned';
  }
}
