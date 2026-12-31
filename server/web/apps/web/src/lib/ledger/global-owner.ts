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

export interface StoredGlobalOwner {
  readonly globalOwnerKind: DbLedgerGlobalOwnerKind | null;
  readonly globalOwnerOrganizationId: string | null;
}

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
