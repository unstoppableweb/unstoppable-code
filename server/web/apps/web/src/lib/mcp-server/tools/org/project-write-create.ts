import { z } from 'zod';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { prisma } from '@/lib/prisma';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import type { OrgProjectDetail } from '@canopy/protocol/org-projects';
import { idempotencyKeySchema, organizationIdSchema } from './common';
import { toolError, type ToolError } from '../../tool-errors';

const grantPrincipalSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), userId: organizationIdSchema }),
  z.strictObject({ type: z.literal('team'), teamId: organizationIdSchema }),
  z.strictObject({ type: z.literal('organization') }),
]);

const projectGrantSchema = z.strictObject({
  principal: grantPrincipalSchema,
  defaultListed: z.boolean(),
});

const repositoryToCreateSchema = z.strictObject({
  providerRepoId: z.string().regex(/^[1-9][0-9]{0,15}$/),
  owner: z.string().min(1).max(255),
  name: z.string().min(1).max(255),
  defaultBranch: z.string().max(255).nullable().optional(),
  displayName: z.string().max(256).optional(),
});

/** The tool accepts one repository, then adapts it to the browser batch API. */
export const orgProjectCreateInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  repository: repositoryToCreateSchema,
  grants: z.array(projectGrantSchema).max(500).default([]),
  privateMemory: z.boolean().optional(),
  idempotencyKey: idempotencyKeySchema,
});

export const orgProjectCreateOutputSchema = z.strictObject({
  projectId: organizationIdSchema,
  name: z.string(),
  revision: z.number().int().min(1),
});

export type OrgProjectCreateInput = z.infer<typeof orgProjectCreateInputSchema>;
export type OrgProjectCreateOutput = z.infer<
  typeof orgProjectCreateOutputSchema
>;

/** Only the safe, stable fields needed by the caller are returned. */
export function projectCreateOutput(
  project: Pick<OrgProjectDetail, 'id' | 'name' | 'revision'>,
): OrgProjectCreateOutput {
  return {
    projectId: project.id,
    name: project.name,
    revision: project.revision,
  };
}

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

/** The MCP write mirrors the browser route's user-level rollout check. */
export async function orgProjectCreationEnabled(user: {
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

export function orgProjectCreationUnavailable(): ToolError {
  return toolError(
    'tool_disabled',
    'Organization project creation is not available.',
  );
}

/** Map service failures to bounded MCP errors without leaking implementation details. */
export function orgProjectCreateServiceError(error: unknown): ToolError {
  if (error instanceof TrackedWorkspaceServiceError) {
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The organization project arguments are invalid.',
      );
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', 'The organization project was not found.');
    }
    if (error.status === 409) {
      return toolError(
        'conflict',
        'The organization project changed before this call completed.',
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
        'The organization project arguments are invalid.',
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
        'The organization project changed before this call completed.',
      );
    }
  }

  return toolError(
    'internal_error',
    'The organization project could not be created.',
  );
}
