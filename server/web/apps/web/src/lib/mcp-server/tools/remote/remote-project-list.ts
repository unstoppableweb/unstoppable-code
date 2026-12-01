import { z } from 'zod';
import {
  projectPageSchema,
  projectSummarySchema,
  type ProjectSummary,
} from '@canopy/protocol/portable-tasks';
import { resolveOrganizationTarget } from '../../organization-target';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { remoteAgentReads } from './target';
import {
  projectRemoteProjects,
  remoteReadMetadata,
  refreshRemote,
  resolveProjectIdentity,
  selectedRemoteProjectIds,
  snapshotProjects,
  type RemoteReadMetadata,
} from './projection';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 50;

const inputSchema = z.strictObject({
  remoteId: z.uuid(),
  noCache: z.boolean().default(false),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.uuid().optional(),
});

const readMetadataSchema = z.strictObject({
  source: z.enum(['cached', 'live']),
  observationKind: z.enum(['server_held', 'desktop_rebuilt']),
  observedAt: z.iso.datetime().nullable(),
  repliedAt: z.iso.datetime().nullable(),
});

const cursorPayloadSchema = z
  .strictObject({
    projects: z.array(projectSummarySchema),
    metadata: readMetadataSchema,
    commandId: z.string().min(1).max(128).nullable(),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .refine(
    ({ metadata, commandId }) =>
      metadata.source === 'live'
        ? metadata.observationKind === 'desktop_rebuilt' &&
          metadata.observedAt !== null &&
          metadata.repliedAt !== null &&
          commandId !== null
        : metadata.observationKind === 'server_held' &&
          metadata.repliedAt === null &&
          commandId === null,
    { message: 'The cursor snapshot source and command id do not match.' },
  );

function cursorBinding(
  context: ServerAuthorizedToolContext,
  remoteId: string,
): Record<string, unknown> {
  return {
    remoteId,
    organizations: context.policy.organizations,
    projects: context.policy.projects,
  };
}

function invalidCursor(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

async function revalidateProjects(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  projects: readonly ProjectSummary[],
): Promise<ProjectSummary[]> {
  const selected = selectedRemoteProjectIds(context, remote);
  const visible: ProjectSummary[] = [];
  for (const project of projects) {
    if (
      project.remoteId !== remote.remoteId ||
      (selected !== null && !selected.has(project.projectId))
    ) {
      continue;
    }
    const localWorkspaceId = await resolveProjectIdentity(
      context,
      remote,
      project.projectId,
    );
    if (localWorkspaceId === null) continue;
    if (project.organizationId !== null) {
      const organization = await resolveOrganizationTarget(
        context,
        project.organizationId,
        { access: 'read', minRole: null },
      );
      if (
        !organization.ok ||
        organization.organization.externalId !== project.organizationId
      ) {
        continue;
      }
    }
    visible.push(project);
  }
  return visible;
}

export async function runConnectedProjectList(
  input: Omit<z.infer<typeof inputSchema>, 'remoteId'>,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<z.infer<typeof projectPageSchema>>> {
  try {
    const binding = cursorBinding(context, remote.remoteId);

    if (input.cursor !== undefined) {
      const parsed = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'project_list',
          cursor: input.cursor,
          binding,
        }),
      );
      if (
        !parsed.success ||
        parsed.data.offset >= parsed.data.projects.length
      ) {
        return invalidCursor();
      }

      const { projects, metadata, commandId, offset } = parsed.data;
      const candidates = projects.slice(offset, offset + input.limit);
      const items = await revalidateProjects(context, remote, candidates);
      const nextOffset = offset + candidates.length;
      const nextCursor =
        nextOffset < projects.length
          ? await createToolCursor(context, {
              toolName: 'project_list',
              binding,
              payload: { projects, metadata, commandId, offset: nextOffset },
            })
          : null;
      return {
        ok: true,
        output: { items, nextCursor, ...metadata },
        text: 'Loaded projects.',
      };
    }

    const service = remoteAgentReads(remote, {
      chargeRefreshes: input.noCache,
    });
    // A direct remote has no server-held copy: every read is live.
    const refreshed = await refreshRemote(service, context, remote, {
      scope: 'overview',
    });
    if (!refreshed.ok) return refreshed;
    const metadata: RemoteReadMetadata = remoteReadMetadata(refreshed.value);
    const commandId: string | null = refreshed.value.commandId;
    const projects: ProjectSummary[] = await projectRemoteProjects(
      context,
      remote,
      snapshotProjects(refreshed.value),
      metadata,
    );

    const items = projects.slice(0, input.limit);
    const nextCursor =
      items.length < projects.length
        ? await createToolCursor(context, {
            toolName: 'project_list',
            binding,
            payload: {
              projects,
              metadata,
              commandId,
              offset: items.length,
            },
          })
        : null;
    return {
      ok: true,
      output: { items, nextCursor, ...metadata },
      text: 'Loaded projects.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Projects could not be loaded.'),
    };
  }
}
