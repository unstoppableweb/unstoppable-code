import { Buffer } from 'node:buffer';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { type ToolServiceOutcome } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import {
  mintCloudEntityIds,
  resolveCloudEntity,
} from '../../cloud-entity-identities';
import { TOOL_RESULT_MAX_BYTES, toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { authorityReadMetadata, isSandboxRelativePath } from './common';
import {
  CLOUD_FILE_LIST_MAX_ENTRIES,
  cloudFileCursorPayloadSchema,
  compareCloudFileCursorAfter,
  mapCloudFileReadError,
  safeDirectCloudFileEntries,
  type CloudFileCursorAfter,
  type SafeCloudFileListingEntry,
} from './file-helpers';

import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostFileListInput,
  HostFileListResult,
} from '../../host-wire/task-chat';
import { resolveCloudFileScope } from './file-scope';
import { listProjectFiles } from './workspace-file-list';

const TASK_NOT_FOUND = 'This task was not found.';
const FILE_NOT_FOUND = 'This file was not found.';
const FILES_UNAVAILABLE = 'Task files could not be loaded.';
const NEXT_CURSOR_PREVIEW = '00000000-0000-4000-8000-000000000000';

type CloudFileListEntry = SafeCloudFileListingEntry & {
  readonly fileId: string;
};

function projectCloudFileListEntry(
  entry: CloudFileListEntry,
  observedAt: string,
): HostFileListResult['items'][number] {
  return {
    host: 'linux-managed',
    fileId: entry.fileId,
    name: entry.name,
    kind: entry.kind,
    sizeBytes: entry.sizeBytes,
    observedAt,
  };
}

function successResultBytes(
  structuredContent: Record<string, unknown>,
  text: string,
): number {
  const serialized = JSON.stringify({
    content: [{ type: 'text', text }],
    structuredContent,
    isError: false,
  });
  return Buffer.byteLength(serialized ?? '', 'utf8');
}

function takePageWithinResultBudget(
  entries: readonly CloudFileListEntry[],
  limit: number,
  observedAt: string,
): CloudFileListEntry[] {
  const items: CloudFileListEntry[] = [];
  const readMetadata = authorityReadMetadata(new Date(observedAt));
  for (const entry of entries.slice(0, limit)) {
    const nextItems: HostFileListResult['items'] = [...items, entry].map(
      (item) => projectCloudFileListEntry(item, observedAt),
    );
    const text = `Loaded ${nextItems.length} files and folders.`;
    const output: HostFileListResult = {
      host: 'linux-managed',
      items: nextItems,
      nextCursor: NEXT_CURSOR_PREVIEW,
      ...readMetadata,
    };
    if (successResultBytes(output, text) > TOOL_RESULT_MAX_BYTES) {
      break;
    }
    items.push(entry);
  }
  return items;
}

async function run(
  input: HostFileListInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostFileListResult>> {
  const toolName = 'file_list';
  try {
    const resolved = await resolveCloudFileScope(context, input);
    if (!resolved.ok) return resolved;

    const binding = {
      host: 'linux-managed',
      organizationId: resolved.organizationId,
      projectId: resolved.workspace.externalId,
      taskId: input.taskId ?? null,
      parentFileId: input.parentFileId ?? null,
    };

    let after: CloudFileCursorAfter | null = null;
    let parentFileId = input.parentFileId ?? null;
    if (input.cursor !== undefined) {
      const payload = cloudFileCursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName,
          cursor: input.cursor,
          binding,
        }),
      );
      if (!payload.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      }
      after = payload.data.after;
      parentFileId = payload.data.parentFileId;
    }

    let parentPath = '.';
    if (parentFileId !== null) {
      const parent = await resolveCloudEntity(context, {
        entityKind: 'FILE',
        parentNamespace: resolved.scopeId,
        externalId: parentFileId,
      });
      if (parent === null || !isSandboxRelativePath(parent.localId)) {
        return {
          ok: false,
          error: toolError('not_found', FILE_NOT_FOUND),
        };
      }
      parentPath = parent.localId;
    }

    const observedAt = new Date().toISOString();
    const source = resolved.source;
    let safeEntries: SafeCloudFileListingEntry[];
    if (source.kind === 'workspace') {
      if (parentFileId !== null) {
        return { ok: false, error: toolError('not_found', FILE_NOT_FOUND) };
      }
      safeEntries = await listProjectFiles(resolved.workspace, context.user.id);
      safeEntries.sort(compareCloudFileCursorAfter);
    } else {
      const listing = await getCoreFacade().listSessionFiles(
        source.accountId,
        source.sessionId,
        {
          path: parentPath,
          depth: 0,
          includeHidden: false,
          limit: CLOUD_FILE_LIST_MAX_ENTRIES,
          key: source.key,
          wake: false,
        },
      );
      safeEntries = safeDirectCloudFileEntries(
        listing.entries,
        parentPath,
      ).slice(0, CLOUD_FILE_LIST_MAX_ENTRIES);
    }
    safeEntries = safeEntries.filter(
      (entry) =>
        after === null || compareCloudFileCursorAfter(entry, after) > 0,
    );
    const ids = await mintCloudEntityIds(context, {
      entityKind: 'FILE',
      parentNamespace: resolved.scopeId,
      localIds: safeEntries.map((entry) => entry.localId),
    });
    const entries = safeEntries.flatMap((entry) => {
      const fileId = ids.get(entry.localId);
      return fileId === undefined ? [] : [{ ...entry, fileId }];
    });
    const pageItems = takePageWithinResultBudget(
      entries,
      input.limit,
      observedAt,
    );
    const remaining = entries.slice(pageItems.length);
    const lastReturnedEntry = pageItems[pageItems.length - 1];
    const nextCursor =
      remaining.length === 0 || lastReturnedEntry === undefined
        ? null
        : await createToolCursor(context, {
            toolName,
            binding,
            payload: {
              parentFileId,
              after: {
                kind: lastReturnedEntry.kind,
                name: lastReturnedEntry.name,
                localId: lastReturnedEntry.localId,
              },
            },
          });
    const output: HostFileListResult = {
      host: 'linux-managed',
      items: pageItems.map((entry) =>
        projectCloudFileListEntry(entry, observedAt),
      ),
      nextCursor,
      ...authorityReadMetadata(new Date(observedAt)),
    };
    return {
      ok: true,
      output,
      text: `Loaded ${pageItems.length} files and folders.`,
    };
  } catch (error) {
    const mapped = mapCloudFileReadError(error, {
      notFound: TASK_NOT_FOUND,
      unavailable: FILES_UNAVAILABLE,
    });
    return { ok: false, error: mapped };
  }
}

export const managedFileListRoute: ManagedHostRoute<
  HostFileListInput,
  HostFileListResult
> = { managed: run };
