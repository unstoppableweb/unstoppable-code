import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import { isWorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
import { listOrganizationsForUser } from './team-service';
import { prisma } from '@/lib/prisma';

/**
 * The viewer's memberships in the shape the context picker renders
 * (CAN-2953): id, name, role. Server-side only; the layout resolves it once
 * per page for signed-in, non-guest users while the org-projects flag is on.
 * `githubInstallationId` comes from the organization's ACTIVE GitHub
 * connection (REG-3091), `null` without one.
 */
export async function loadWorkspaceContextOrganizations(user: {
  id: number;
}): Promise<WorkspaceContextOrganization[]> {
  const organizations = await listOrganizationsForUser(user);
  const connections =
    organizations.length === 0
      ? []
      : await prisma.organizationGitHubConnection.findMany({
          where: {
            status: 'ACTIVE',
            organization: {
              externalId: { in: organizations.map(({ id }) => id) },
            },
          },
          select: {
            installationId: true,
            organization: { select: { externalId: true } },
          },
        });
  const installationIds = new Map(
    connections.map((connection) => [
      connection.organization.externalId,
      String(connection.installationId),
    ]),
  );
  return organizations.flatMap((organization) =>
    isWorkspaceContextOrganizationRole(organization.role)
      ? [
          {
            id: organization.id,
            name: organization.name,
            role: organization.role,
            githubInstallationId: installationIds.get(organization.id) ?? null,
            ...(typeof organization.logoUrl === 'string' &&
            organization.logoUrl.length > 0
              ? { logoUrl: organization.logoUrl }
              : {}),
          },
        ]
      : [],
  );
}
