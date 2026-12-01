import { Prisma } from '../../../generated/client';
import type {
  LedgerGlobalOwnerKind as DbLedgerGlobalOwnerKind,
  LedgerScopeKind as DbLedgerScopeKind,
  LedgerScopeState as DbLedgerScopeState,
} from '../../../generated/client';

/** Whether a write failed on a unique constraint (Prisma `P2002`). */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

/** A scope row held under `FOR UPDATE` for the rest of the transaction. */
export interface LockedLedgerScope {
  readonly id: number;
  readonly externalId: string;
  readonly userId: number;
  readonly kind: DbLedgerScopeKind;
  readonly state: DbLedgerScopeState;
  readonly authorityId: string | null;
  readonly writerDeviceId: string;
  readonly writerInstallationGeneration: number;
  readonly writerNonce: string;
  readonly writerEpoch: number;
  readonly supersededWriterSessions: string[];
  readonly acknowledgedSequence: bigint;
  /** A global scope's pinned owner; null on a task scope. */
  readonly globalOwnerKind: DbLedgerGlobalOwnerKind | null;
  readonly globalOwnerOrganizationId: string | null;
}

/**
 * Locks a scope row by its ledger ID, so registrations and pushes for one
 * scope apply one at a time. Null when the mirror has no such scope.
 */
export async function lockLedgerScope(
  tx: Prisma.TransactionClient,
  ledgerId: string,
): Promise<LockedLedgerScope | null> {
  const locked = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
    SELECT "id" FROM "ledger_scopes"
    WHERE "external_id" = ${ledgerId}::uuid
    FOR UPDATE
  `);
  const id = locked[0]?.id;
  if (id === undefined) return null;
  return tx.ledgerScope.findUnique({
    where: { id },
    select: {
      id: true,
      externalId: true,
      userId: true,
      kind: true,
      state: true,
      authorityId: true,
      writerDeviceId: true,
      writerInstallationGeneration: true,
      writerNonce: true,
      writerEpoch: true,
      supersededWriterSessions: true,
      acknowledgedSequence: true,
      globalOwnerKind: true,
      globalOwnerOrganizationId: true,
    },
  });
}
