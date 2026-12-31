import type { IncomingTeamInvitation } from '@canopy/protocol/settings/organization';

interface ListedOrganization {
  readonly id: string;
  readonly name: string;
}

function normalized(value: string): string {
  return value.trim().toLowerCase();
}

export function resolveJoinedOrganization<T extends ListedOrganization>({
  invite,
  before,
  after,
}: {
  readonly invite: Pick<
    IncomingTeamInvitation,
    'organizationId' | 'organizationName'
  >;
  readonly before: readonly ListedOrganization[];
  readonly after: readonly T[];
}): T | null {
  if (invite.organizationId !== undefined) {
    const wanted = normalized(invite.organizationId);
    return after.find((org) => normalized(org.id) === wanted) ?? null;
  }
  const known = new Set(before.map((org) => normalized(org.id)));
  const name = normalized(invite.organizationName);
  const candidates = after.filter(
    (org) => !known.has(normalized(org.id)) && normalized(org.name) === name,
  );
  const [only] = candidates;
  return candidates.length === 1 && only !== undefined ? only : null;
}
