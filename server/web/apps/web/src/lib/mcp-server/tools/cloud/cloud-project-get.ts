import { z } from 'zod';
import {
  projectGetResultSchema,
  projectSummarySchema,
} from '@canopy/protocol/portable-tasks';
import { prisma } from '@/lib/prisma';
import { type ToolServiceOutcome } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  authorityReadMetadata,
  cloudProjectKind,
  cloudSafeName,
  mapCloudReadError,
  resolveCloudProject,
} from './common';

const inputSchema = z.strictObject({
  organizationId: z.uuid(),
  projectId: z.uuid(),
});

type ProjectSummary = z.infer<typeof projectSummarySchema>;

function projectReadError(error: unknown): ToolError {
  try {
    return mapCloudReadError(error, {
      notFound: 'This project was not found.',
      unavailable: 'Project details could not be loaded.',
    });
  } catch {
    return toolError('unavailable', 'Project details could not be loaded.');
  }
}

export async function runCloudProjectGet(
  input: z.infer<typeof inputSchema>,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<z.infer<typeof projectGetResultSchema>>> {
  try {
    const resolved = await resolveCloudProject(context, input);
    if (!resolved.ok) return resolved;

    const row = await (context.db ?? prisma).cloudWorkspace.findFirst({
      where: {
        id: resolved.workspace.id,
        externalId: resolved.workspace.externalId,
        ownerOrganizationId: resolved.workspace.ownerOrganization?.id ?? null,
        archivedAt: null,
        purgedAt: null,
        account: { userId: context.user.id },
      },
      select: { name: true },
    });
    if (row === null) {
      return {
        ok: false,
        error: toolError('not_found', 'This project was not found.'),
      };
    }

    const observedAt = new Date();
    const project: ProjectSummary = {
      projectId: resolved.workspace.externalId,
      organizationId: resolved.organization.externalId,
      remoteId: null,
      name: cloudSafeName(row.name, 'Untitled project', 160),
      status: 'active',
      kind: cloudProjectKind(resolved.workspace.executionKind),
      observedAt: observedAt.toISOString(),
      source: 'live',
    };

    return {
      ok: true,
      output: { project, ...authorityReadMetadata(observedAt) },
      text: 'Loaded project details.',
    };
  } catch (error) {
    return { ok: false, error: projectReadError(error) };
  }
}

export { inputSchema, projectGetResultSchema };
