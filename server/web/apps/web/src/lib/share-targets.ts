import type { ShareOrganizationAccess } from '@canopy/protocol/sharing';
import type { ShareTargetSummary } from '@canopy/ui-app/sharing';
import { fetchBackendUrl } from '@/lib/backend-api/base';

/**
 * The signed-in account's share targets and organization access, read from
 * the account routes every web share dialog uses (workspace templates and
 * shared artifacts).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The member count both account routes send, for People with access. */
function memberCountOf(item: Record<string, unknown>): {
  memberCount?: number;
} {
  return typeof item.memberCount === 'number' &&
    Number.isInteger(item.memberCount) &&
    item.memberCount >= 0
    ? { memberCount: item.memberCount }
    : {};
}

/**
 * Advisory per-organization share access for the signed-in account, or
 * `undefined` when it can't be read. Absence never blocks a share; only an
 * owner can choose a plan.
 */
export async function loadOrganizationAccess(): Promise<
  readonly ShareOrganizationAccess[] | undefined
> {
  try {
    const response = await fetchBackendUrl(
      '/account/organizations?include=sharingAccess',
      { cache: 'no-store' },
    );
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.organizations)) return undefined;
    return body.organizations.flatMap((item): ShareOrganizationAccess[] => {
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        typeof item.name !== 'string'
      ) {
        return [];
      }
      const access = isRecord(item.sharingAccess) ? item.sharingAccess : null;
      return [
        {
          organizationId: item.id,
          organizationName: item.name,
          ...(typeof access?.teamsEntitled === 'boolean'
            ? { teamsEntitled: access.teamsEntitled }
            : {}),
          ...(typeof item.role === 'string'
            ? { canChoosePlan: item.role === 'OWNER' }
            : {}),
        },
      ];
    });
  } catch {
    return undefined;
  }
}

export async function listShareTargets(
  kind: 'teams' | 'organizations',
  query: string,
): Promise<readonly ShareTargetSummary[]> {
  const organizationsResponse = await fetchBackendUrl(
    '/account/organizations',
    { cache: 'no-store' },
  );
  // Team sharing can be disabled for an otherwise valid signed-in account.
  // Public must stay available in that state, so absence of the management
  // surface means an empty target list rather than a disconnected account.
  if (
    organizationsResponse.status === 403 ||
    organizationsResponse.status === 404
  ) {
    return [];
  }
  if (!organizationsResponse.ok) {
    throw new Error(`Couldn’t load ${kind}.`);
  }
  const organizationsBody: unknown = await organizationsResponse.json();
  if (
    !isRecord(organizationsBody) ||
    !Array.isArray(organizationsBody.organizations)
  ) {
    throw new Error(`Couldn’t load ${kind}.`);
  }
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const organizations = organizationsBody.organizations.flatMap(
    (item): ShareTargetSummary[] => {
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        typeof item.name !== 'string'
      ) {
        return [];
      }
      if (
        kind === 'organizations' &&
        normalizedQuery &&
        !item.name.toLocaleLowerCase().includes(normalizedQuery)
      ) {
        return [];
      }
      return [
        {
          id: item.id,
          name: item.name,
          ...memberCountOf(item),
        },
      ];
    },
  );
  if (kind === 'organizations') return organizations;

  const details = await Promise.all(
    organizations.map(async (organization): Promise<unknown> => {
      const response = await fetchBackendUrl(
        `/account/organizations/${encodeURIComponent(organization.id)}`,
        { cache: 'no-store' },
      );
      if (response.status === 403 || response.status === 404) return null;
      if (!response.ok) throw new Error('Couldn’t load teams.');
      return response.json();
    }),
  );
  return details.flatMap((detail, index): ShareTargetSummary[] => {
    const organization = organizations[index];
    if (
      organization === undefined ||
      !isRecord(detail) ||
      !Array.isArray(detail.subTeams)
    ) {
      return [];
    }
    return detail.subTeams.flatMap((item): ShareTargetSummary[] => {
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        typeof item.name !== 'string'
      ) {
        return [];
      }
      if (
        normalizedQuery &&
        !item.name.toLocaleLowerCase().includes(normalizedQuery)
      ) {
        return [];
      }
      return [
        {
          id: item.id,
          name: item.name,
          organizationId: organization.id,
          secondaryLabel: organization.name,
          ...memberCountOf(item),
        },
      ];
    });
  });
}
