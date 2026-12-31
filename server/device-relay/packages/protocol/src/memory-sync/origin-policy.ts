import type { MemoryScopeKind } from './records';

export interface MemoryOriginPolicy {
  readonly scopeKind: MemoryScopeKind;
  readonly blockedOriginOrganizationIds: ReadonlySet<string>;
}

export function isMemoryNoteOriginBlocked(
  policy: MemoryOriginPolicy,
  originOrganizationId: string | null,
): boolean {
  return (
    policy.scopeKind === 'user' &&
    originOrganizationId !== null &&
    policy.blockedOriginOrganizationIds.has(originOrganizationId)
  );
}
