import { z } from 'zod';
import type { RemoteControlTaskRef } from '@canopy/protocol/remote-control/shell';
import {
  CloudProjectRepositoryError,
  resolveCloudProjectRepository,
} from '@/lib/cloud/cloud-project-repository';
import {
  CloudTaskRefsError,
  listCloudTaskRefs,
} from '@/lib/cloud/cloud-task-refs';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskCreateRefListInput,
  HostTaskCreateRefListResult,
} from '../../host-wire/task-chat';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import { fitReadPage, truncateReadText } from '../hosts/read-result-budget';
import { mapCloudReadError, resolveCloudProjectById } from './common';

const TOOL_NAME = 'task_create_ref_list';
const MAX_TITLE_CHARACTERS = 300;
const PLACEHOLDER_CURSOR = '00000000-0000-4000-8000-000000000000';
const position = z.strictObject({ offset: z.number().int().positive() });

type RefItem = HostTaskCreateRefListResult['items'][number];

function refItem(
  ref: RemoteControlTaskRef,
  repository: string,
): RefItem | null {
  const checkout =
    ref.checkedOutWorktreeId === undefined
      ? { checkedOut: false }
      : { checkedOut: true, existingTaskId: ref.checkedOutWorktreeId };
  if (ref.kind === 'branch') {
    return {
      kind: 'branch',
      target: ref.name,
      name: ref.name,
      local: ref.local,
      remote: ref.remote,
      isDefault: ref.isDefault,
      ...checkout,
    };
  }
  if (ref.updatedAt === undefined) return null;
  return {
    kind: 'pr',
    target: `${repository}#${ref.number}`,
    number: ref.number,
    title: truncateReadText(ref.title, MAX_TITLE_CHARACTERS),
    headBranch: ref.headBranch,
    baseBranch: ref.baseBranch,
    draft: ref.draft,
    updatedAt: ref.updatedAt,
    ...checkout,
  };
}

function refused(error: ToolError): { ok: false; error: ToolError } {
  return { ok: false, error };
}

function listingError(error: unknown): ToolError {
  if (error instanceof CloudProjectRepositoryError) {
    switch (error.code) {
      case 'project_not_found':
        return toolError('not_found', 'This project was not found.');
      case 'unsupported_project':
        return toolError(
          'capability_missing',
          "Listing branches and pull requests is not available for this project's repository.",
        );
      case 'github_not_connected':
        return toolError('failed_precondition', error.message);
    }
  }
  if (error instanceof CloudTaskRefsError) {
    switch (error.code) {
      case 'invalid_argument':
        return toolError('invalid_argument', error.message);
      case 'github_not_connected':
        return toolError('failed_precondition', error.message);
      case 'listing_failed':
        return toolError('unavailable', error.message);
    }
  }
  return mapCloudReadError(error, {
    notFound: 'This project was not found.',
    unavailable: 'Task references could not be listed.',
  });
}

export const managedTaskCreateRefListRoute: ManagedHostRoute<
  HostTaskCreateRefListInput,
  HostTaskCreateRefListResult
> = {
  managed: async (input, context) => {
    const project = await resolveCloudProjectById(context, input.projectId);
    if (!project.ok) return project;
    const binding = {
      host: input.host,
      projectId: input.projectId,
      kind: input.kind ?? null,
      query: input.query ?? null,
    };
    let offset = 0;
    if (input.cursor !== undefined) {
      const cursor = position.safeParse(
        await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding,
        }),
      );
      if (!cursor.success) {
        return refused(
          toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        );
      }
      offset = cursor.data.offset;
    }
    const metadata = {
      source: 'live' as const,
      observedAt: context.now.toISOString(),
    };
    // A cowork project has no repository to create from.
    if (project.workspace.executionKind !== 'REPOSITORY') {
      return {
        ok: true,
        output: { host: input.host, items: [], nextCursor: null, ...metadata },
        text: 'Loaded 0 task references.',
      };
    }

    let repository: string;
    let page: Awaited<ReturnType<typeof listCloudTaskRefs>>;
    try {
      const resolved = await resolveCloudProjectRepository({
        userId: context.user.id,
        workspaceExternalId: project.workspace.externalId,
      });
      repository = `${resolved.ownerLogin}/${resolved.repoName}`;
      page = await listCloudTaskRefs({
        userId: context.user.id,
        workspaceExternalId: project.workspace.externalId,
        kind: input.kind,
        query: input.query,
        limit: input.limit,
        offset,
      });
    } catch (error) {
      return refused(listingError(error));
    }

    // `consumed` counts source refs, so a trimmed page resumes after its last item.
    const entries = page.items.flatMap((ref, index) => {
      const item = refItem(ref, repository);
      return item === null ? [] : [{ item, consumed: index + 1 }];
    });
    const fitted = fitReadPage(entries, (candidate) => ({
      structuredContent: {
        host: input.host,
        items: candidate.map((entry) => entry.item),
        nextCursor:
          candidate.length < entries.length || page.nextOffset !== undefined
            ? PLACEHOLDER_CURSOR
            : null,
        ...metadata,
      },
      text: `Loaded ${candidate.length} task references.`,
    }));
    if (fitted === null) {
      return refused(
        toolError(
          'resource_exhausted',
          'The result is larger than this server returns in one call.',
        ),
      );
    }
    const last = fitted.items.at(-1);
    const nextOffset =
      fitted.hasMore && last !== undefined
        ? offset + last.consumed
        : page.nextOffset;
    const nextCursor =
      nextOffset === undefined
        ? null
        : await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding,
            payload: { offset: nextOffset },
          });
    return {
      ok: true,
      output: {
        host: input.host,
        items: fitted.items.map((entry) => entry.item),
        nextCursor,
        ...metadata,
      },
      text: `Loaded ${fitted.items.length} task references.`,
    };
  },
};
