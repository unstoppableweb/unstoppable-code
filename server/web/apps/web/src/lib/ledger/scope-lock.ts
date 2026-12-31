import { Prisma } from '../../../generated/client';
import type {
  LedgerGlobalOwnerKind as DbLedgerGlobalOwnerKind,
  LedgerScopeKind as DbLedgerScopeKind,
  LedgerScopeState as DbLedgerScopeState,
} from '../../../generated/client';

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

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
  readonly globalOwnerKind: DbLedgerGlobalOwnerKind | null;
  readonly globalOwnerOrganizationId: string | null;
}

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
