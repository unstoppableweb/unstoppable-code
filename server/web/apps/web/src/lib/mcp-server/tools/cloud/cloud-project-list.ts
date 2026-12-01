import { z } from 'zod';
import {
  projectPageSchema,
  projectSummarySchema,
} from '@canopy/protocol/portable-tasks';
import type { CloudWorkspaceExecutionKind } from '@/lib/cloud/cloud-repository-contracts';
import { prisma } from '@/lib/prisma';
import { type ToolServiceOutcome } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  authorityReadMetadata,
  cloudProjectKind,
  cloudProjectOrganizationId,
  cloudSafeName,
  coveredCloudOrganizations,
  selectedCloudProjectIds,
  mapCloudReadError,
  resolveCloudOrganization,
} from './common';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 50;
const PROJECT_SCAN_BATCH_SIZE = 100;

const inputSchema = z.strictObject({
  organizationId: z.uuid().optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.uuid().optional(),
});

const cursorPositionSchema = z.strictObject({
  createdAt: z.iso.datetime(),
  id: z.number().int().positive(),
});

type ProjectSummary = z.infer<typeof projectSummarySchema>;

function projectReadError(error: unknown): ToolError {
  try {
    return mapCloudReadError(error, {
      notFound: 'This project was not found.',
      unavailable: 'Projects could not be loaded.',
    });
  } catch {
    return toolError('unavailable', 'Projects could not be loaded.');
  }
}

export async function runCloudProjectList(
  input: z.infer<typeof inputSchema>,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<z.infer<typeof projectPageSchema>>> {
  try {
    let selectedOrganizationId: string | null = null;
    if (input.organizationId !== undefined) {
      const resolved = await resolveCloudOrganization(
        context,
        input.organizationId,
      );
      if (!resolved.ok) return resolved;
      selectedOrganizationId = resolved.organization.externalId;
    }

    const covered = await coveredCloudOrganizations(context);
    const selectedProjects = selectedCloudProjectIds(context);
    const organizationIds = Array.from(covered.keys()).sort();
    const binding = {
      organizationId: selectedOrganizationId,
      organizationIds,
    };

    let position: z.infer<typeof cursorPositionSchema> | undefined;
    if (input.cursor !== undefined) {
      const parsed = cursorPositionSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'project_list',
          cursor: input.cursor,
          binding,
        }),
      );
      if (!parsed.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      }
      position = parsed.data;
    }

    const visible: Array<{
      row: {
        id: number;
        externalId: string;
        name: string;
        createdAt: Date;
        executionKind: CloudWorkspaceExecutionKind;
      };
      organizationId: string;
    }> = [];
    let scanPosition = position;
    let hasMore = false;
    const db = context.db ?? prisma;

    for (;;) {
      const rows = await db.cloudWorkspace.findMany({
        where: {
          archivedAt: null,
          purgedAt: null,
          account: { userId: context.user.id },
          ...(scanPosition === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { gt: new Date(scanPosition.createdAt) } },
                  {
                    createdAt: new Date(scanPosition.createdAt),
                    id: { gt: scanPosition.id },
                  },
                ],
              }),
        },
        select: {
          id: true,
          externalId: true,
          name: true,
          createdAt: true,
          executionKind: true,
          ownerOrganization: {
            select: { id: true, externalId: true, deletedAt: true },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: PROJECT_SCAN_BATCH_SIZE,
      });
      if (rows.length === 0) break;

      for (const row of rows) {
        scanPosition = {
          createdAt: row.createdAt.toISOString(),
          id: row.id,
        };
        // As the web listing (REG-3091), a deleted organization's projects
        // are not listed, not filed under Personal.
        if (
          row.ownerOrganization !== null &&
          row.ownerOrganization.deletedAt !== null
        ) {
          continue;
        }
        const organizationId = await cloudProjectOrganizationId(
          context,
          row.ownerOrganization,
        );
        if (
          organizationId === null ||
          !covered.has(organizationId) ||
          (selectedOrganizationId !== null &&
            organizationId !== selectedOrganizationId) ||
          (selectedProjects !== null && !selectedProjects.has(row.externalId))
        ) {
          continue;
        }
        if (visible.length === input.limit) {
          hasMore = true;
          break;
        }
        visible.push({ row, organizationId });
      }

      if (hasMore || rows.length < PROJECT_SCAN_BATCH_SIZE) break;
    }

    const observedAt = new Date();
    const items: ProjectSummary[] = visible.map(({ row, organizationId }) => ({
      projectId: row.externalId,
      organizationId,
      remoteId: null,
      name: cloudSafeName(row.name, 'Untitled project', 160),
      status: 'active',
      kind: cloudProjectKind(row.executionKind),
      observedAt: observedAt.toISOString(),
      source: 'live',
    }));
    const lastVisible = visible.at(-1);
    const nextCursor =
      hasMore && lastVisible !== undefined
        ? await createToolCursor(context, {
            toolName: 'project_list',
            binding,
            payload: {
              createdAt: lastVisible.row.createdAt.toISOString(),
              id: lastVisible.row.id,
            },
          })
        : null;

    return {
      ok: true,
      output: {
        items,
        nextCursor,
        ...authorityReadMetadata(observedAt),
      },
      text: `Loaded ${items.length} projects.`,
    };
  } catch (error) {
    return { ok: false, error: projectReadError(error) };
  }
}

export { inputSchema, projectPageSchema };
