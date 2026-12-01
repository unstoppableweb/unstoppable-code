import type { MemorySyncErrorCode } from '@canopy/protocol/memory-sync';

/*
 * Refusals are results, not exceptions: each carries the wire error code the
 * route (PR 5) answers with, plus the detail that code's body needs.
 */

type DetailedFailureCode =
  | 'memory_revision_conflict'
  | 'memory_notes_changed'
  | 'memory_lease_held';

export type MemorySyncSimpleFailureCode = Exclude<
  MemorySyncErrorCode,
  DetailedFailureCode
>;

export type MemorySyncFailure =
  | { readonly ok: false; readonly code: MemorySyncSimpleFailureCode }
  | {
      readonly ok: false;
      readonly code: 'memory_revision_conflict';
      readonly headRevision: number;
    }
  | {
      readonly ok: false;
      readonly code: 'memory_notes_changed';
      readonly noteIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: 'memory_lease_held';
      readonly holderKind: 'desktop' | 'cloud';
      readonly expiresAt: Date;
    };

export function memorySyncFailure(
  code: MemorySyncSimpleFailureCode,
): MemorySyncFailure {
  return { ok: false, code };
}

/** A scope as callers name it: the account and the scope's external ID. */
export interface MemoryScopeAddress {
  readonly userId: number;
  readonly scopeId: string;
}
