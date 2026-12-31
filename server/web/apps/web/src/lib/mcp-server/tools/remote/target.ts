import { z } from 'zod';
import type {
  AgentProject,
  RemoteControlAgentReadService,
} from '@/lib/mcp-server/remotes/reads';
import type { DirectSessionOpenResult } from '../../remotes/direct/call-session';
import {
  createDirectAgentReads,
  createDirectHostReads,
  directReadError,
  type RemoteHostReads,
} from './direct-reads';
import {
  mintRemoteEntityIds,
  resolveRemoteEntity,
} from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  PROJECT_NAMESPACE,
  projectRemoteProjects,
  remoteNotFound,
  remoteReadMetadata,
  resolveProjectIdentity,
  type RemoteReadMetadata,
} from './projection';

type Failure = { ok: false; error: ToolError };

export type ExtendedReadMetadata =
  | RemoteReadMetadata
  | {
      source: 'live';
      observationKind: 'desktop_rpc';
      observedAt: string | null;
      repliedAt: string;
    };

export type RemoteProjectScope = {
  projectKind?: 'repository' | 'no_repository' | null;
  projectId: string;
  localWorkspaceId: string;
  organizationId: string | null;
};

export type RemoteReadTarget = RemoteProjectScope & {
  taskKind?: 'worktree' | 'work_entry';
  remote: ResolvedRemote;
  worktreeId: string | null;
  localWorktreeId: string | null;
};

export function worktreeParentNamespace(localWorkspaceId: string): string {
  return JSON.stringify(['workspace', localWorkspaceId]);
}

export function openDirectSession(
  remote: ResolvedRemote,
): Promise<DirectSessionOpenResult> {
  const session = remote.direct?.session;
  return session === undefined
    ? Promise.resolve({
        ok: false,
        error: toolError(
          'internal_error',
          'The tool could not complete the call.',
        ),
      })
    : session.open();
}

export function remoteAgentReads(
  remote: ResolvedRemote,
  options: { chargeRefreshes?: boolean } = {},
): RemoteControlAgentReadService {
  return createDirectAgentReads(() => openDirectSession(remote), options);
}

export async function remoteHostReads(
  remote: ResolvedRemote,
): Promise<{ ok: true; reads: RemoteHostReads } | Failure> {
  const opened = await openDirectSession(remote);
  if (!opened.ok) return { ok: false, error: opened.error };
  return { ok: true, reads: createDirectHostReads(opened.session) };
}

export async function authorizeRemoteProject(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localWorkspaceId: string,
): Promise<{ ok: true; scope: RemoteProjectScope } | Failure> {
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: [localWorkspaceId],
  });
  const projectId = ids.get(localWorkspaceId);
  if (projectId === undefined) return remoteNotFound();
  const cached = await remoteAgentReads(remote).getProject({
    sessionId: remote.sessionId,
    localWorkspaceId,
  });
  if (!cached.ok) return cached;
  const project = cached.value.project;
  if (project === null || project.localWorkspaceId !== localWorkspaceId) {
    return remoteNotFound();
  }
  const [summary] = await projectRemoteProjects(
    context,
    remote,
    [project],
    remoteReadMetadata(cached.value),
  );
  if (summary === undefined || summary.projectId !== projectId) {
    return remoteNotFound();
  }
  return {
    ok: true,
    scope: {
      projectId,
      projectKind: project.kind ?? null,
      localWorkspaceId,
      organizationId: summary.organizationId,
    },
  };
}

export async function authorizeRemoteProjects(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localWorkspaceIds: readonly string[],
  options: { requireAll?: boolean } = {},
): Promise<
  { ok: true; scopes: ReadonlyMap<string, RemoteProjectScope> } | Failure
> {
  const requested = [...new Set(localWorkspaceIds)];
  const scopes = new Map<string, RemoteProjectScope>();
  if (requested.length === 0) return { ok: true, scopes };
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: requested,
  });
  const minted = requested.filter((localId) => ids.has(localId));
  if (options.requireAll === true && minted.length < requested.length) {
    return { ok: true, scopes };
  }

  const reads = remoteAgentReads(remote);
  const listed = await reads.listProjects({ sessionId: remote.sessionId });
  if (!listed.ok) return listed;
  const wanted = new Set(minted);
  const found = new Map<string, AgentProject>();
  for (const project of listed.value.projects) {
    if (wanted.has(project.localWorkspaceId)) {
      found.set(project.localWorkspaceId, project);
    }
  }
  for (const localWorkspaceId of minted) {
    if (found.has(localWorkspaceId)) continue;
    const read = await reads.getProject({
      sessionId: remote.sessionId,
      localWorkspaceId,
    });
    if (!read.ok && read.error.code !== 'not_found') return read;
    const project = read.ok ? read.value.project : null;
    if (project === null || project.localWorkspaceId !== localWorkspaceId) {
      if (options.requireAll === true) return { ok: true, scopes };
      continue;
    }
    found.set(localWorkspaceId, project);
  }

  const summaries = new Map(
    (
      await projectRemoteProjects(
        context,
        remote,
        [...found.values()],
        remoteReadMetadata(listed.value),
      )
    ).map((summary) => [summary.projectId, summary]),
  );
  for (const localWorkspaceId of minted) {
    const projectId = ids.get(localWorkspaceId);
    const project = found.get(localWorkspaceId);
    const summary =
      projectId === undefined ? undefined : summaries.get(projectId);
    if (
      projectId === undefined ||
      project === undefined ||
      summary === undefined
    ) {
      continue;
    }
    scopes.set(localWorkspaceId, {
      projectId,
      projectKind: project.kind ?? null,
      localWorkspaceId,
      organizationId: summary.organizationId,
    });
  }
  return { ok: true, scopes };
}

type RemoteReadTargetInput = {
  projectId: string;
  worktreeId?: string | null;
};
type RemoteReadTargetResult = { ok: true; target: RemoteReadTarget } | Failure;

export async function resolveRemoteReadTarget(
  context: ServerAuthorizedToolContext,
  input: RemoteReadTargetInput,
  remote: ResolvedRemote,
): Promise<RemoteReadTargetResult> {
  const localWorkspaceId = await resolveProjectIdentity(
    context,
    remote,
    input.projectId,
  );
  if (localWorkspaceId === null) return remoteNotFound();
  const authorized = await authorizeRemoteProject(
    context,
    remote,
    localWorkspaceId,
  );
  if (!authorized.ok) return authorized;
  if (authorized.scope.projectId !== input.projectId) return remoteNotFound();

  let localWorktreeId: string | null = null;
  if (input.worktreeId !== undefined && input.worktreeId !== null) {
    const identity = await resolveRemoteEntity(context, remote, {
      entityKind: 'WORKTREE',
      externalId: input.worktreeId,
    });
    if (
      identity === null ||
      identity.parentNamespace !== worktreeParentNamespace(localWorkspaceId)
    ) {
      return remoteNotFound();
    }
    localWorktreeId = identity.localId;
  }
  return {
    ok: true,
    target: {
      ...authorized.scope,
      remote,
      worktreeId: localWorktreeId === null ? null : (input.worktreeId ?? null),
      localWorktreeId,
    },
  };
}

function remoteInactive(lastSeenAt: Date | null): Failure {
  return {
    ok: false,
    error: {
      ...toolError('host_offline', 'This host is offline.'),
      ...(lastSeenAt ? { lastSeenAt: lastSeenAt.toISOString() } : {}),
    },
  };
}

export async function requireActiveRemote(
  remote: ResolvedRemote,
): Promise<Failure | null> {
  return remote.connection === 'active'
    ? null
    : remoteInactive(remote.lastSeenAt);
}

export async function remoteControlReadFailure(
  remote: ResolvedRemote,
  status: number,
): Promise<Failure> {
  if (status === 409) return remoteInactive(remote.lastSeenAt);
  return { ok: false, error: directReadError(status) };
}

export function desktopRpcMetadata(
  observedAt: string | null,
  repliedAt: Date,
): ExtendedReadMetadata {
  return {
    source: 'live',
    observationKind: 'desktop_rpc',
    observedAt,
    repliedAt: repliedAt.toISOString(),
  };
}

export const SNAPSHOT_ITEM_CAP = 1000;
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

const snapshotMetadataSchema = z.union([
  z.strictObject({
    source: z.literal('cached'),
    observationKind: z.literal('server_held'),
    observedAt: z.iso.datetime().nullable(),
    repliedAt: z.null(),
  }),
  z.strictObject({
    source: z.literal('live'),
    observationKind: z.literal('desktop_rebuilt'),
    observedAt: z.iso.datetime(),
    repliedAt: z.iso.datetime(),
  }),
  z.strictObject({
    source: z.literal('live'),
    observationKind: z.literal('desktop_rpc'),
    observedAt: z.iso.datetime().nullable(),
    repliedAt: z.iso.datetime(),
  }),
]);

export type SnapshotPage<T> = {
  ok: true;
  items: T[];
  nextCursor: string | null;
  metadata: ExtendedReadMetadata;
  cut: boolean;
};

export type SnapshotPageWithMetadata<T, Metadata> = {
  ok: true;
  items: T[];
  nextCursor: string | null;
  metadata: Metadata;
  cut: boolean;
};

function invalidCursor(): Failure {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

export type SnapshotBinding = {
  remoteId: string;
  projectId: string | null;
  worktreeId: string | null;
  noCache: boolean;
  filters: Readonly<Record<string, string | null>>;
};

export async function pageFrozenSnapshotWithMetadata<T, Metadata>(
  context: ServerAuthorizedToolContext,
  input: {
    toolName: string;
    binding: SnapshotBinding;
    cursor?: string;
    limit?: number;
    itemSchema: z.ZodType<T>;
    metadataSchema: z.ZodType<Metadata>;
    fitPage?: (
      page: readonly T[],
      metadata: Metadata,
      hasMoreAfterPage: boolean,
    ) => readonly T[] | null;
    load: () => Promise<
      { ok: true; items: T[]; metadata: Metadata; cut: boolean } | Failure
    >;
  },
): Promise<SnapshotPageWithMetadata<T, Metadata> | Failure> {
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? DEFAULT_PAGE_LIMIT), 1),
    MAX_PAGE_LIMIT,
  );
  const binding = {
    ...input.binding,
    organizations: context.policy.organizations,
    projects: context.policy.projects,
  };
  const payloadSchema = z.strictObject({
    items: z.array(input.itemSchema).max(SNAPSHOT_ITEM_CAP),
    metadata: input.metadataSchema,
    cut: z.boolean(),
    offset: z.number().int().nonnegative().max(SNAPSHOT_ITEM_CAP),
  });

  let items: T[];
  let metadata: Metadata;
  let cut: boolean;
  let offset: number;
  if (input.cursor !== undefined) {
    const parsed = payloadSchema.safeParse(
      await readToolCursor(context, {
        toolName: input.toolName,
        cursor: input.cursor,
        binding,
      }),
    );
    if (!parsed.success || parsed.data.offset >= parsed.data.items.length) {
      return invalidCursor();
    }
    ({ items, metadata, cut, offset } = parsed.data);
  } else {
    const loaded = await input.load();
    if (!loaded.ok) return loaded;
    items = loaded.items.slice(0, SNAPSHOT_ITEM_CAP);
    metadata = loaded.metadata;
    cut = loaded.cut || loaded.items.length > SNAPSHOT_ITEM_CAP;
    offset = 0;
  }

  const page = items.slice(offset, offset + limit);
  let emitted = page;
  if (input.fitPage !== undefined) {
    const fitted = input.fitPage(
      page,
      metadata,
      offset + page.length < items.length,
    );
    if (
      fitted === null ||
      fitted.length > page.length ||
      (page.length > 0 && fitted.length === 0) ||
      !fitted.every((item, index) => item === page[index])
    ) {
      return {
        ok: false,
        error: {
          ...toolError(
            'resource_exhausted',
            'An item cannot fit within the server response limit.',
          ),
          retry: 'never',
        },
      };
    }
    emitted = [...fitted];
  }
  const nextOffset = offset + emitted.length;
  const nextCursor =
    nextOffset < items.length
      ? await createToolCursor(context, {
          toolName: input.toolName,
          binding,
          payload: { items, metadata, cut, offset: nextOffset },
        })
      : null;
  return { ok: true, items: emitted, nextCursor, metadata, cut };
}

export async function pageFrozenSnapshot<T>(
  context: ServerAuthorizedToolContext,
  input: {
    toolName: string;
    binding: SnapshotBinding;
    cursor?: string;
    limit?: number;
    itemSchema: z.ZodType<T>;
    load: () => Promise<
      | { ok: true; items: T[]; metadata: ExtendedReadMetadata; cut: boolean }
      | Failure
    >;
  },
): Promise<SnapshotPage<T> | Failure> {
  return pageFrozenSnapshotWithMetadata<T, ExtendedReadMetadata>(context, {
    ...input,
    metadataSchema: snapshotMetadataSchema,
  });
}
