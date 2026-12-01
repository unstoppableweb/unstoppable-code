import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { prisma } from '@/lib/prisma';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import { safeDisplayName } from '../../display-name';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import type { ResolvedOrganization } from './common';

export type OrganizationRepositoryIdentity = {
  repositoryId: string;
  owner: string;
  name: string;
  displayName: string;
};

async function loadBrowserFeatureIdentity(
  userId: number,
  externalId: string,
): Promise<BrowserFeatureFlagUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { externalId: true, email: true, name: true, role: true },
  });
  if (user === null || user.externalId !== externalId) return null;
  return {
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
  };
}

/** The browser's route uses this same user-level org-projects rollout. */
export async function orgRepositoryUpdatesEnabled(user: {
  id: number;
  externalId: string;
}): Promise<boolean> {
  try {
    const identity = await loadBrowserFeatureIdentity(user.id, user.externalId);
    return (
      identity !== null &&
      (await isCanopyOrgProjectsEnabledForBrowserUser(identity))
    );
  } catch {
    return false;
  }
}

export function orgRepositoryUpdatesUnavailable(): ToolError {
  return toolError(
    'tool_disabled',
    'Organization repository updates are not available.',
  );
}

function displayName(
  repositoryId: string,
  owner: string | null,
  name: string | null,
): string {
  const label =
    owner !== null && owner.length > 0 && name !== null && name.length > 0
      ? `${owner}/${name}`
      : `Repository ${repositoryId}`;
  return safeDisplayName(label);
}

function repositoryWriteError(error: unknown): ToolError {
  if (error instanceof TrackedWorkspaceServiceError) {
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The organization repository arguments are invalid.',
      );
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (error.status === 404) {
      return toolError(
        'not_found',
        'The organization repository was not found.',
      );
    }
    if (error.status === 409) {
      return toolError(
        'conflict',
        'The organization repository changed before this call completed.',
      );
    }
  }
  if (error instanceof TeamServiceError) {
    const code = error.details?.code;
    if (
      code === 'github-not-connected' ||
      code === 'github-installation-suspended' ||
      code === 'github-installation-unavailable'
    ) {
      return toolError(
        'capability_missing',
        'The organization GitHub installation is not available.',
      );
    }
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The organization repository arguments are invalid.',
      );
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', 'The organization was not found.');
    }
    if (error.status === 409) {
      return toolError(
        'conflict',
        'The organization repository changed before this call completed.',
      );
    }
  }
  return toolError(
    'internal_error',
    'The organization repository could not be loaded.',
  );
}

function identityFromStoredName(
  repositoryId: string,
  owner: string | null,
  name: string | null,
): OrganizationRepositoryIdentity {
  return {
    repositoryId,
    owner: owner ?? '',
    name: name ?? '',
    displayName: displayName(repositoryId, owner, name),
  };
}

/**
 * Resolve a confirmation label from organization-owned persisted state. A
 * repository with no persisted project or hidden row still has a safe selector
 * label; updating visibility is addressed by the canonical provider id and
 * does not require a Teams-gated installation listing.
 */
export async function resolveOrganizationRepository(
  context: ServerAuthorizedToolContext,
  organization: ResolvedOrganization,
  repositoryId: string,
): Promise<
  | { ok: true; repository: OrganizationRepositoryIdentity }
  | { ok: false; error: ToolError }
> {
  void context;
  try {
    const [tracked, hidden] = await Promise.all([
      prisma.trackedWorkspaceRepository.findFirst({
        where: {
          provider: 'GITHUB',
          providerRepoId: repositoryId,
          trackedWorkspace: {
            ownerType: 'ORGANIZATION',
            ownerOrganizationId: organization.id,
            state: { not: 'DELETED' },
          },
        },
        select: { ownerLogin: true, repoName: true },
      }),
      prisma.trackedWorkspaceHiddenRepository.findUnique({
        where: {
          organizationId_provider_providerRepoId: {
            organizationId: organization.id,
            provider: 'GITHUB',
            providerRepoId: repositoryId,
          },
        },
        select: { ownerLogin: true, repoName: true },
      }),
    ]);

    if (tracked !== null) {
      return {
        ok: true,
        repository: identityFromStoredName(
          repositoryId,
          tracked.ownerLogin,
          tracked.repoName,
        ),
      };
    }
    if (hidden !== null) {
      return {
        ok: true,
        repository: identityFromStoredName(
          repositoryId,
          hidden.ownerLogin,
          hidden.repoName,
        ),
      };
    }
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization repository could not be loaded.',
      ),
    };
  }

  return {
    ok: true,
    repository: identityFromStoredName(repositoryId, null, null),
  };
}

export { repositoryWriteError };
