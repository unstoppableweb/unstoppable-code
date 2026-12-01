import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostFileListInput,
  HostFileListResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import {
  filePageSchema,
  fileSummarySchema,
  type FileSummary,
} from '@canopy/protocol/portable-tasks';
import type { RemoteControlDirectoryListing } from '@canopy/protocol/remote-control/shell';
import type { ToolServiceOutcome } from '../../define-tool';
import {
  mintRemoteEntityIds,
  resolveRemoteEntity,
} from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  name,
  iso,
  remoteNotFound,
  refreshRemote,
  snapshotTaskEntities,
} from './projection';
import {
  desktopRpcMetadata,
  pageFrozenSnapshot,
  remoteControlReadFailure,
  remoteAgentReads,
  remoteHostReads,
  requireActiveRemote,
  SNAPSHOT_ITEM_CAP,
} from './target';

type PortableFilePage = z.infer<typeof filePageSchema>;

type RemoteFileListInput = HostFileListInput;

type RemoteFileListProjection<Output extends Record<string, unknown>> = {
  readonly project: (page: PortableFilePage) => Output;
  readonly preResolved: ResolvedRemote;
  readonly toolName?: string;
};

const localIdSchema = z
  .string()
  .min(1)
  .refine((value) => Array.from(value).length <= 2048);
const namespaceSchema = z.tuple([
  z.literal('file'),
  localIdSchema,
  localIdSchema,
  localIdSchema,
]);
function safePath(value: string): boolean {
  return (
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 1024 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !/^[a-z]:/iu.test(value) &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
    value
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..')
  );
}
function basename(value: string): string {
  return name(value.split(/[\\/]/u).at(-1) ?? '', 'Folder', 255);
}
function matches(
  listing: RemoteControlDirectoryListing,
  workspace: string,
  worktree: string,
  root: string,
  path: string,
): boolean {
  return (
    listing.workspaceLocalId === workspace &&
    listing.worktreeLocalId === worktree &&
    listing.fileRootLocalId === root &&
    listing.path === path
  );
}
function invalidDirectory() {
  return {
    ok: false as const,
    error: toolError(
      'invalid_argument',
      'Choose a directory to list its files.',
    ),
  };
}

/** Lists files within an authorized connected scope. */
async function runConnectedFileList<Output extends Record<string, unknown>>(
  input: RemoteFileListInput,
  context: ServerAuthorizedToolContext,
  projection: RemoteFileListProjection<Output>,
): Promise<ToolServiceOutcome<Output>> {
  try {
    const deadline = Date.now() + 25_000;
    if (projection.preResolved === undefined) return remoteNotFound();
    const resolved = await resolveConnectedContentTarget(
      context,
      input,
      projection.preResolved,
    );
    if (!resolved.ok) return resolved;
    const target = resolved.target;
    let directory: {
      workspace: string;
      worktree: string;
      root: string;
      path: string;
      namespace: string;
    } | null = null;
    if (input.parentFileId != null) {
      const identity = await resolveRemoteEntity(context, target.remote, {
        entityKind: 'FILE',
        externalId: input.parentFileId,
      });
      if (identity === null) return remoteNotFound();
      let raw: unknown;
      try {
        raw = JSON.parse(identity.parentNamespace);
      } catch {
        return remoteNotFound();
      }
      const parsed = namespaceSchema.safeParse(raw);
      if (
        !parsed.success ||
        JSON.stringify(parsed.data) !== identity.parentNamespace ||
        (identity.localId !== '.' && !safePath(identity.localId))
      ) {
        return remoteNotFound();
      }
      const [, workspace, worktree, root] = parsed.data;
      if (
        workspace !== target.localWorkspaceId ||
        (target.localWorktreeId !== null && target.localWorktreeId !== worktree)
      ) {
        return remoteNotFound();
      }
      directory = {
        workspace,
        worktree,
        root,
        path: identity.localId === '.' ? '' : identity.localId,
        namespace: identity.parentNamespace,
      };
    }
    const parent = directory;
    const page = await pageFrozenSnapshot(context, {
      toolName: projection.toolName ?? 'file_list',
      binding: {
        remoteId: target.remote.remoteId,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        noCache: input.noCache ?? false,
        filters: { parentFileId: input.parentFileId ?? null },
      },
      cursor: input.cursor,
      // Names are bounded below the serialized result ceiling, including the
      // host selector added by the unified route.
      limit: Math.min(input.limit, 40),
      itemSchema: fileSummarySchema,
      load: async () => {
        const inactive = await requireActiveRemote(target.remote);
        if (inactive !== null) return inactive;
        const hostReads = await remoteHostReads(target.remote);
        if (!hostReads.ok) return hostReads;
        const reads = hostReads.reads;
        const items: FileSummary[] = [];
        if (parent === null) {
          let localContainers: string[];
          if (target.localWorktreeId !== null) {
            localContainers = [target.localWorktreeId];
          } else if (target.taskKind === 'work_entry') {
            // The host's canonical cowork file scope is the project home,
            // independent of whether it currently has any Work Entries.
            localContainers = ['home'];
          } else {
            const service = remoteAgentReads(target.remote);
            if (input.noCache === true) {
              const refreshed = await refreshRemote(
                service,
                context,
                target.remote,
                {
                  scope: 'workspace',
                  localWorkspaceId: target.localWorkspaceId,
                },
              );
              if (!refreshed.ok) return refreshed;
              localContainers = snapshotTaskEntities(refreshed.value)
                .filter(
                  (task) => task.localWorkspaceId === target.localWorkspaceId,
                )
                .map((task) => task.localTaskId);
            } else {
              const listed = await service.listTasks({
                sessionId: target.remote.sessionId,
                localWorkspaceId: target.localWorkspaceId,
              });
              if (!listed.ok) return listed;
              localContainers = (listed.value.taskEntities ?? [])
                .filter(
                  (task) => task.localWorkspaceId === target.localWorkspaceId,
                )
                .map((task) => task.localTaskId);
            }
          }
          const rootsToProject: Awaited<ReturnType<typeof reads.fileRoots>>[] =
            [];
          const containers = [...new Set(localContainers)];
          for (const localContainer of containers.slice(0, SNAPSHOT_ITEM_CAP)) {
            const remaining = deadline - Date.now();
            if (remaining <= 0)
              return {
                ok: false,
                error: toolError(
                  'deadline_exceeded',
                  'The file listing did not complete in time.',
                ),
              };
            const stillActive = await requireActiveRemote(target.remote);
            if (stillActive !== null) return stillActive;
            const roots = await reads.fileRoots(
              {
                projectId: target.localWorkspaceId,
                worktreeId: localContainer,
              },
              { timeoutMs: remaining },
            );
            if (!roots.ok)
              return remoteControlReadFailure(target.remote, roots.status);
            rootsToProject.push(roots);
          }
          const metadata = desktopRpcMetadata(null, new Date());
          for (const roots of rootsToProject) {
            if (!roots.ok) continue;
            for (const root of roots.roots) {
              if (
                root.workspaceLocalId !== target.localWorkspaceId ||
                !localContainers.includes(root.worktreeLocalId) ||
                !localIdSchema.safeParse(root.fileRootLocalId).success
              )
                continue;
              const ids = await mintRemoteEntityIds(context, target.remote, {
                entityKind: 'FILE',
                parentNamespace: JSON.stringify([
                  'file',
                  root.workspaceLocalId,
                  root.worktreeLocalId,
                  root.fileRootLocalId,
                ]),
                localIds: ['.'],
              });
              const fileId = ids.get('.');
              if (fileId !== undefined)
                items.push({
                  fileId,
                  name: basename(root.label),
                  kind: 'directory',
                  sizeBytes: null,
                  observedAt: null,
                });
            }
          }
          return {
            ok: true,
            items,
            metadata,
            cut: containers.length > SNAPSHOT_ITEM_CAP,
          };
        }
        // A file identity carries no type. Resolve its type from its parent's
        // direct listing rather than guessing from a path or reading content.
        if (parent.path !== '') {
          const containingPath = parent.path.split('/').slice(0, -1).join('/');
          const containing = await reads.directory({
            projectId: parent.workspace,
            worktreeId: parent.worktree,
            repoId: parent.root,
            relativeDir: containingPath,
          });
          if (!containing.ok)
            return remoteControlReadFailure(target.remote, containing.status);
          if (
            !matches(
              containing.listing,
              parent.workspace,
              parent.worktree,
              parent.root,
              containingPath,
            )
          )
            return remoteNotFound();
          const entry = containing.listing.entries.find(
            (item) => item.path === parent.path,
          );
          if (entry === undefined) return remoteNotFound();
          if (entry.type !== 'directory') return invalidDirectory();
          const inactiveAgain = await requireActiveRemote(target.remote);
          if (inactiveAgain !== null) return inactiveAgain;
        }
        const response = await reads.directory({
          projectId: parent.workspace,
          worktreeId: parent.worktree,
          repoId: parent.root,
          relativeDir: parent.path,
        });
        if (!response.ok)
          return remoteControlReadFailure(target.remote, response.status);
        const metadata = desktopRpcMetadata(null, new Date());
        if (
          !matches(
            response.listing,
            parent.workspace,
            parent.worktree,
            parent.root,
            parent.path,
          )
        )
          return remoteNotFound();
        const entries = response.listing.entries.filter(
          (entry) =>
            safePath(entry.path) &&
            entry.path.split('/').slice(0, -1).join('/') === parent.path,
        );
        const ids = await mintRemoteEntityIds(context, target.remote, {
          entityKind: 'FILE',
          parentNamespace: parent.namespace,
          localIds: entries.map((entry) => entry.path),
        });
        for (const entry of entries) {
          const fileId = ids.get(entry.path);
          if (fileId === undefined) continue;
          items.push({
            fileId,
            name: basename(entry.path),
            kind: entry.type,
            sizeBytes:
              entry.size !== undefined &&
              Number.isSafeInteger(entry.size) &&
              entry.size >= 0
                ? entry.size
                : null,
            observedAt: iso(entry.modifiedAt),
          });
        }
        return { ok: true, items, metadata, cut: false };
      },
    });
    if (!page.ok) return page;
    const portablePage: PortableFilePage = {
      items: page.items,
      nextCursor: page.nextCursor,
      ...page.metadata,
    };
    return {
      ok: true,
      output: projection.project(portablePage),
      text: page.cut
        ? 'Listed files. The list was shortened.'
        : 'Listed files.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Files could not be loaded.'),
    };
  }
}

export const connectedFileListRoute: ConnectedHostRoute<
  HostFileListInput,
  HostFileListResult
> = {
  connected: (input, context, remote) =>
    runConnectedFileList(input, context, {
      preResolved: remote,
      project: (page) => ({
        host: input.host,
        items: page.items.map((item) => ({ ...item, host: input.host })),
        nextCursor: page.nextCursor,
        ...projectContentMetadata(page),
      }),
    }),
};
