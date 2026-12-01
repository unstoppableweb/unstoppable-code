// ---------------------------------------------------------------------------
// Web core artifact reads (CAN-4159): `core.artifact.list` and `.get` over a
// cloud chat's attachments and deliverables and a workspace's files.
//
// An owner must be the caller's, resolved as the REST attachment, deliverable
// and workspace file routes resolve it, on every call: an artifact ID names its
// owner (`att:` / `dlv:` + chat, `wsf:` + workspace) and `get` rechecks it.
// Metadata only: `transfer` is null and the bytes stay on the REST content
// routes until the worker download streams land (CAN-4157). Nothing here wakes
// a sandbox or spends credits; these are blob and Core metadata reads.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_ARTIFACT_LIST_VERSION_REVISION,
  CORE_ARTIFACT_QUERY_DEFINITIONS,
  type CoreArtifact,
  type CoreArtifactOwner,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import type {
  CoreDeliverableRef,
  CoreWorkspaceFileRef,
} from '@/lib/agentic-core/types';
import type { CoreSessionAttachment } from '@/lib/cloud/core-wire';
import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const DEFS = CORE_ARTIFACT_QUERY_DEFINITIONS;
type ListParams = z.output<(typeof DEFS)['core.artifact.list']['params']>;
type ListResult = z.output<(typeof DEFS)['core.artifact.list']['result']>;
type GetParams = z.output<(typeof DEFS)['core.artifact.get']['params']>;

export interface WebCoreChatArtifacts {
  readonly attachments: readonly CoreSessionAttachment[];
  readonly deliverables: readonly CoreDeliverableRef[];
}

/** The owners' inventories; null when the owner is not the caller's. */
export interface WebCoreArtifactSources {
  chat(userId: number, chatId: string): Promise<WebCoreChatArtifacts | null>;
  workspace(
    userId: number,
    workspaceId: string,
  ): Promise<readonly CoreWorkspaceFileRef[] | null>;
  workspaceFilesEnabled(): boolean;
}

const notFound = () =>
  refuse('not_found', 'The artifact or its owner was not found.', {
    code: 'core.artifact.notFound',
  });

const unsupported = (option: string) =>
  refuse('capability_unavailable', `This core does not serve ${option}.`, {
    details: { option },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest' },
  });

const iso = (value: string): string => new Date(value).toISOString();

async function artifactsOf(
  sources: WebCoreArtifactSources,
  session: WebCoreSession,
  owner: CoreArtifactOwner,
  /** List revision 2: each workspace file's current version id. */
  versions = false,
): Promise<CoreArtifact[]> {
  if (owner.revision !== undefined) throw unsupported('owner.revision');
  if (owner.digest !== undefined) throw unsupported('owner.digest');
  const base = { owner, availability: 'available', transfer: null } as const;
  if (owner.kind === 'chat') {
    const chat = await sources.chat(session.user.id, owner.id);
    if (chat === null) throw notFound();
    return [
      ...chat.attachments.map((row) => {
        // Core sends it from agentic-core #457 on; never invent one.
        if (row.createdAt === undefined)
          throw refuse('internal', 'Core attachment lacks createdAt.');
        return {
          ...base,
          artifactId: `att:${owner.id}:${row.id}`,
          kind: 'attachment' as const,
          name: row.filename,
          mediaType: row.mediaType,
          sizeBytes: row.size,
          sha256: row.contentSha256,
          createdAt: iso(row.createdAt),
        };
      }),
      ...chat.deliverables.map((row) => ({
        ...base,
        artifactId: `dlv:${owner.id}:${row.deliverableId}`,
        kind: 'file' as const,
        name: row.filename,
        mediaType: row.mediaType,
        sizeBytes: row.sizeBytes,
        sha256: row.contentSha256,
        createdAt: iso(row.createdAt),
      })),
    ];
  }
  if (owner.kind !== 'workspace' || !sources.workspaceFilesEnabled())
    throw unsupported('owner.kind');
  const files = await sources.workspace(session.user.id, owner.id);
  if (files === null) throw notFound();
  return files.map((row) => ({
    ...base,
    artifactId: `wsf:${owner.id}:${row.id}`,
    kind: 'file' as const,
    name: row.name,
    mediaType: row.version.mediaType,
    sizeBytes: row.version.size,
    sha256: row.version.contentSha256,
    createdAt: iso(row.createdAt),
    availability: row.removedAt === null ? 'available' : 'deleted',
    ...(versions ? { versionId: row.version.id } : {}),
  }));
}

async function list(
  sources: WebCoreArtifactSources,
  session: WebCoreSession,
  params: ListParams,
): Promise<ListResult> {
  if (params.owner === null) throw unsupported('owner');
  // shortcut: an offset over the owner's whole inventory, which shifts when
  // artifacts are added; upgrade when Core pages artifacts itself.
  const offset =
    params.cursor === null
      ? 0
      : /^[1-9]\d{0,8}$/.test(params.cursor)
        ? Number(params.cursor)
        : -1;
  if (offset < 0)
    throw refuse('invalid_argument', 'The cursor is not one this core issued.');
  const matching = (
    await artifactsOf(
      sources,
      session,
      params.owner,
      params.revision === CORE_ARTIFACT_LIST_VERSION_REVISION,
    )
  )
    .filter(
      (artifact) =>
        (params.kinds.length === 0 || params.kinds.includes(artifact.kind)) &&
        (params.states.length === 0 ||
          params.states.includes(artifact.availability)),
    )
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        a.artifactId.localeCompare(b.artifactId),
    );
  const end = offset + params.limit;
  return {
    artifacts: matching.slice(offset, end),
    nextCursor: end < matching.length ? String(end) : null,
  };
}

const OWNER_PREFIXES = { att: 'chat', dlv: 'chat', wsf: 'workspace' } as const;

async function get(
  sources: WebCoreArtifactSources,
  session: WebCoreSession,
  { artifactId }: GetParams,
): Promise<CoreArtifact> {
  const [prefix, ownerId, itemId] = artifactId.split(':');
  const kind =
    prefix === 'att' || prefix === 'dlv' || prefix === 'wsf'
      ? OWNER_PREFIXES[prefix]
      : undefined;
  if (kind === undefined || !ownerId || !itemId) throw notFound();
  const artifact = (
    await artifactsOf(sources, session, { kind, id: ownerId })
  ).find((candidate) => candidate.artifactId === artifactId);
  if (artifact === undefined) throw notFound();
  return artifact;
}

export const WEB_CORE_ARTIFACT_HANDLERS = { list, get };

const sourceUnavailable = (): WebCoreError =>
  refuse('unavailable', 'The artifact source is unavailable.', {
    retry: { kind: 'same_request' },
  });

/** Typed, so the dispatcher answers the call instead of failing the POST. */
function sourceFailure(error: unknown): WebCoreError {
  if (error instanceof WebCoreError) return error;
  const status =
    error instanceof Error && 'status' in error ? error.status : undefined;
  return typeof status === 'number' && (status === 429 || status >= 500)
    ? sourceUnavailable()
    : refuse('internal', 'The artifact source failed.');
}

export const ARTIFACT_SOURCES: WebCoreArtifactSources = {
  async chat(userId, chatId) {
    const [{ getOwnedChat }, { CoreApiError, getCoreFacade }] =
      await Promise.all([
        import('@/lib/cloud/cloud-service'),
        import('@/lib/agentic-core/core-facade'),
      ]);
    const core = getCoreFacade();
    try {
      const chat = await getOwnedChat(userId, chatId);
      if (chat === null) return null;
      const attachments = await core.listSessionAttachmentRows(
        chat.accountId,
        chat.coreAgentSessionId,
      );
      const deliverables: CoreDeliverableRef[] = [];
      let cursor: string | undefined;
      for (let page = 0; ; page += 1) {
        // The REST inventory's bound (cloud-workspace-files.ts).
        if (page === 20)
          throw refuse('resource_exhausted', 'Too many deliverables to list.');
        const next = await core.listSessionDeliverables(
          chat.accountId,
          chat.coreAgentSessionId,
          { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
        );
        deliverables.push(...next.deliverables);
        if (next.nextCursor === null) break;
        cursor = next.nextCursor;
      }
      return { attachments, deliverables };
    } catch (error) {
      if (error instanceof CoreApiError && error.status === 404) return null;
      throw sourceFailure(error);
    }
  },
  async workspace(userId, workspaceId) {
    const [{ CloudNotFoundError }, { listCloudWorkspaceFiles }] =
      await Promise.all([
        import('@/lib/cloud/cloud-service'),
        import('@/lib/cloud/cloud-workspace-files'),
      ]);
    let listed: Awaited<ReturnType<typeof listCloudWorkspaceFiles>>;
    try {
      // As the REST GET does, this first reconciles historical attachments
      // and deliverables into the workspace once.
      listed = await listCloudWorkspaceFiles({ userId, workspaceId });
    } catch (error) {
      if (error instanceof CloudNotFoundError) return null;
      throw sourceFailure(error);
    }
    // An unfinished reconcile would list too few files; the next call retries it.
    if (listed.reconcile === 'partial' || listed.reconcile === 'failed')
      throw sourceUnavailable();
    return listed.items;
  },
  workspaceFilesEnabled,
};

function bind<Params, Result>(
  handler: (
    sources: WebCoreArtifactSources,
    session: WebCoreSession,
    params: Params,
  ) => Promise<Result>,
) {
  return ({
    session,
    params,
  }: {
    readonly session: WebCoreSession;
    readonly params: Params;
  }): Promise<Result> => handler(ARTIFACT_SOURCES, session, params);
}

export const WEB_CORE_ARTIFACT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.artifact.list': defineWebCoreOperation(
    'core.artifact.list',
    DEFS['core.artifact.list'],
    bind(list),
  ),
  'core.artifact.get': defineWebCoreOperation(
    'core.artifact.get',
    DEFS['core.artifact.get'],
    bind(get),
  ),
};
