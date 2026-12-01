import {
  isSameLedgerGlobalOwner,
  type LedgerContainer,
  type LedgerGlobalOwner,
} from '@canopy/protocol/canopy-core';
import { prisma } from '@/lib/prisma';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import type {
  LedgerGlobalOwnerKind as DbLedgerGlobalOwnerKind,
  LedgerScopeKind as DbLedgerScopeKind,
} from '../../../generated/client';

/*
 * A global scope's owner (CAN-4545): the account itself, or an organization
 * named by its external ID. The first registration pins it as the writer
 * claimed it; nothing changes it afterwards, and an organization audience is
 * granted, and read, only for that organization. The owner columns hold no
 * foreign key, so a deleted organization never turns a scope Personal.
 */

/** The owner columns as a scope row stores them. */
export interface StoredGlobalOwner {
  readonly globalOwnerKind: DbLedgerGlobalOwnerKind | null;
  readonly globalOwnerOrganizationId: string | null;
}

/** The columns a global scope's first registration writes. */
export function globalOwnerColumns(owner: LedgerGlobalOwner): {
  globalOwnerKind: DbLedgerGlobalOwnerKind;
  globalOwnerOrganizationId: string | null;
} {
  return owner.kind === 'personal'
    ? { globalOwnerKind: 'PERSONAL', globalOwnerOrganizationId: null }
    : {
        globalOwnerKind: 'ORGANIZATION',
        globalOwnerOrganizationId: owner.organizationId.toLowerCase(),
      };
}

/**
 * The owner a scope was pinned to. Null for a task scope, and for a row whose
 * columns do not name one (which the database's CHECK rules out): a caller
 * treats that as no owner at all, so it fails closed.
 */
export function pinnedGlobalOwner(
  scope: StoredGlobalOwner & { readonly kind: DbLedgerScopeKind },
): LedgerGlobalOwner | null {
  if (scope.kind !== 'GLOBAL') return null;
  if (
    scope.globalOwnerKind === 'PERSONAL' &&
    scope.globalOwnerOrganizationId === null
  ) {
    return { kind: 'personal' };
  }
  if (
    scope.globalOwnerKind === 'ORGANIZATION' &&
    scope.globalOwnerOrganizationId !== null
  ) {
    return {
      kind: 'organization',
      organizationId: scope.globalOwnerOrganizationId.toLowerCase(),
    };
  }
  return null;
}

/**
 * Whether a container names this scope's kind and, for a global scope, its
 * pinned owner. A task container never matches a global scope, nor the
 * reverse.
 */
export function containerMatchesScope(
  container: LedgerContainer,
  scope: StoredGlobalOwner & { readonly kind: DbLedgerScopeKind },
  wireKind: LedgerContainer['kind'],
): boolean {
  if (container.kind !== wireKind) return false;
  if (container.kind !== 'global') return scope.kind !== 'GLOBAL';
  const pinned = pinnedGlobalOwner(scope);
  return pinned !== null && isSameLedgerGlobalOwner(container.owner, pinned);
}

/**
 * The names of the organizations among `externalIds` that the reader belongs
 * to right now (live and not Personal), by external ID. A row names its
 * owning organization only to a reader in this map.
 */
export async function visibleOrganizationNames(
  readerId: number,
  externalIds: readonly string[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(externalIds)];
  if (wanted.length === 0) return new Map();
  const memberships = await prisma.organizationUser.findMany({
    where: {
      userId: readerId,
      organization: {
        ...VISIBLE_ORGANIZATION_WHERE,
        externalId: { in: wanted },
      },
    },
    select: { organization: { select: { externalId: true, name: true } } },
  });
  return new Map(
    memberships.map(({ organization }) => [
      organization.externalId.toLowerCase(),
      organization.name,
    ]),
  );
}
