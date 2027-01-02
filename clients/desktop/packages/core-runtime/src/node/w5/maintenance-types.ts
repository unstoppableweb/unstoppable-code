import type { W5Diagnosis } from './maintenance-diagnosis';
import type {
  W5MaintenanceDecision,
  W5MaintenanceDecisionResult,
  W5MaintenanceDecisionRefusal,
} from './maintenance-decisions';
export type W5MaintenanceRefusal =
  | 'invalid-request'
  | 'writer-active'
  | 'runtime-unavailable'
  | 'identity-unprovable'
  | 'claim-held'
  | 'claim-ambiguous'
  | 'endpoint-unavailable'
  | 'claim-lost'
  | 'release-uncertain'
  | 'writer-exit-unconfirmed'
  | 'recovery-required'
  | 'host-active'
  | 'cohort-ambiguous'
  | 'platform-unsupported'
  | W5MaintenanceDecisionRefusal;

export class W5MaintenanceRefusedError extends Error {
  constructor(
    readonly reason: W5MaintenanceRefusal,
    readonly operationError?: unknown,
    readonly decision?: number,
  ) {
    super(`W5 maintenance refused (${reason}).`);
    this.name = 'W5MaintenanceRefusedError';
  }
}

export class W5MaintenanceDecisionError extends Error {
  constructor(
    readonly results: readonly W5MaintenanceDecisionResult[],
    readonly failure: unknown,
    readonly diagnosis?: W5Diagnosis,
  ) {
    super('W5 maintenance stopped while applying resolve decisions.');
    this.name = 'W5MaintenanceDecisionError';
  }
}

export type W5MaintenanceRequest = {
  readonly source: 'offline_maintenance';
} & (
  | { readonly mode: 'diagnose' }
  | { readonly mode: 'reopen' }
  | {
      readonly mode: 'restore';
      readonly backupPath: string;
      readonly unreadableOverride?: string;
    }
  | {
      readonly mode: 'resolve';
      readonly decisions: readonly W5MaintenanceDecision[];
    }
);
export type W5MaintenanceResult =
  | { readonly mode: 'diagnose'; readonly diagnosis: W5Diagnosis }
  | { readonly mode: 'reopen'; readonly diagnosis: W5Diagnosis }
  | { readonly mode: 'restore'; readonly commitId: number }
  | {
      readonly mode: 'resolve';
      readonly results: readonly W5MaintenanceDecisionResult[];
      readonly diagnosis: W5Diagnosis;
    };

export type {
  W5MaintenanceDecision,
  W5MaintenanceDecisionResult,
} from './maintenance-decisions';
