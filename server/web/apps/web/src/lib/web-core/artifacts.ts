import 'server-only';
import { createHash } from 'node:crypto';
import {
  CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  CORE_ARTIFACT_LIST_VERSION_REVISION,
  CORE_ARTIFACT_QUERY_DEFINITIONS,
  type CORE_ARTIFACT_RECONCILE_STATES,
  type CoreArtifact,
  type CoreArtifactOwner,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import type { CoreDeliverableRef } from '@/lib/agentic-core/types';
import type { CloudWorkspaceFileRow } from '@/lib/cloud/cloud-workspace-files';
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

type Kinds = ListParams['kinds'];

export interface WebCoreArtifactSources {
  chat(
    userId: number,
    chatId: string,
    kinds?: Kinds,
  ): Promise<WebCoreChatArtifacts | null>;
  workspace(
    userId: number,
    workspaceId: string,
    options?: { readonly adopt?: boolean },
  ): Promise<WebCoreWorkspaceFiles | null>;
  workspaceFilesEnabled(): boolean;
}

type Reconcile = (typeof CORE_ARTIFACT_RECONCILE_STATES)[number];

export interface WebCoreWorkspaceFiles {
  readonly items: readonly CloudWorkspaceFileRow[];
  readonly reconcile: Reconcile;
}

const sourceUnavailable = (): WebCoreError =>
  refuse('unavailable', 'The artifact source is unavailable.', {
    retry: { kind: 'same_request' },
  });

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
  revision = 1,
  adopt = true,
  kinds: Kinds = [],
): Promise<{ artifacts: CoreArtifact[]; reconcile?: Reconcile }> {
  if (owner.revision !== undefined) throw unsupported('owner.revision');
  if (owner.digest !== undefined) throw unsupported('owner.digest');
  const base = { owner, availability: 'available', transfer: null } as const;
  if (owner.kind === 'chat') {
    const chat = await sources.chat(session.user.id, owner.id, kinds);
    if (chat === null) throw notFound();
    const artifacts: CoreArtifact[] = [
      ...chat.attachments.map((row) => {
        if (row.createdAt === undefined) throw sourceUnavailable();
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
    return { artifacts };
  }
  if (owner.kind !== 'workspace' || !sources.workspaceFilesEnabled())
    throw unsupported('owner.kind');
  const files = await sources.workspace(session.user.id, owner.id, { adopt });
  if (files === null) throw notFound();
  const origins = revision >= CORE_ARTIFACT_LIST_ORIGIN_REVISION;
  if (
    !origins &&
    (files.reconcile === 'partial' || files.reconcile === 'failed')
  )
    throw sourceUnavailable();
  const artifacts: CoreArtifact[] = files.items.map((row) => ({
    ...base,
    artifactId: `wsf:${owner.id}:${row.id}`,
    kind: 'file' as const,
    name: row.name,
    mediaType: row.version.mediaType,
    sizeBytes: row.version.size,
    sha256: row.version.contentSha256,
    createdAt: iso(row.createdAt),
    availability: row.removedAt === null ? 'available' : 'deleted',
    ...(revision >= CORE_ARTIFACT_LIST_VERSION_REVISION
      ? { versionId: row.version.id }
      : {}),
    ...(origins
      ? {
          versionNumber: row.version.number,
          originAgentSessionId: row.originAgentSessionId,
          originChatId: row.originChatId,
        }
      : {}),
  }));
  return origins ? { artifacts, reconcile: files.reconcile } : { artifacts };
}

interface ListKey {
  readonly createdAt: string;
  readonly artifactId: string;
}

const listOrder = (a: ListKey, b: ListKey): number =>
  b.createdAt.localeCompare(a.createdAt) ||
  a.artifactId.localeCompare(b.artifactId);

const foreignCursor = () =>
  refuse('invalid_argument', 'The cursor is not one this core issued.');

const listingOf = ({ owner, kinds, states }: ListParams): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        owner?.kind,
        owner?.id,
        [...kinds].sort(),
        [...states].sort(),
      ]),
    )
    .digest('base64url')
    .slice(0, 16);

const keyCursor = (
  { createdAt, artifactId }: ListKey,
  listing: string,
): string =>
  Buffer.from(JSON.stringify([createdAt, artifactId, listing])).toString(
    'base64url',
  );

const isListedTime = (value: unknown): value is string =>
  typeof value === 'string' &&
  !Number.isNaN(Date.parse(value)) &&
  iso(value) === value;

function cursorKey(cursor: string, listing: string): ListKey {
  let key: unknown;
  try {
    key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw foreignCursor();
  }
  if (
    !Array.isArray(key) ||
    key.length !== 3 ||
    !isListedTime(key[0]) ||
    typeof key[1] !== 'string' ||
    !/^(?:att|dlv|wsf):/.test(key[1]) ||
    key[2] !== listing
  )
    throw foreignCursor();
  return { createdAt: key[0], artifactId: key[1] };
}

async function list(
  sources: WebCoreArtifactSources,
  session: WebCoreSession,
  params: ListParams,
): Promise<ListResult> {
  if (params.owner === null) throw unsupported('owner');
  const keyed = (params.revision ?? 1) >= CORE_ARTIFACT_LIST_ORIGIN_REVISION;
  const listing = listingOf(params);
  let after: ListKey | number = 0;
  if (params.cursor !== null) {
    if (keyed) after = cursorKey(params.cursor, listing);
    else if (/^[1-9]\d{0,8}$/.test(params.cursor))
      after = Number(params.cursor);
    else throw foreignCursor();
  }
  const { artifacts, reconcile } = await artifactsOf(
    sources,
    session,
    params.owner,
    params.revision,
    params.cursor === null,
    params.kinds,
  );
  const matching = artifacts
    .filter(
      (artifact) =>
        (params.kinds.length === 0 || params.kinds.includes(artifact.kind)) &&
        (params.states.length === 0 ||
          params.states.includes(artifact.availability)),
    )
    .sort(listOrder);
  const start =
    typeof after === 'number'
      ? after
      : matching.filter((row) => listOrder(after, row) >= 0).length;
  const end = start + params.limit;
  const page = matching.slice(start, end);
  const last = page.at(-1);
  return {
    artifacts: page,
    nextCursor:
      end < matching.length && last !== undefined
        ? keyed
          ? keyCursor(last, listing)
          : String(end)
        : null,
    ...(reconcile === undefined ? {} : { reconcile }),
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
  ).artifacts.find((candidate) => candidate.artifactId === artifactId);
  if (artifact === undefined) throw notFound();
  return artifact;
}

export const WEB_CORE_ARTIFACT_HANDLERS = { list, get };

function sourceFailure(error: unknown): WebCoreError {
  if (error instanceof WebCoreError) return error;
  const status =
    error instanceof Error && 'status' in error ? error.status : undefined;
  return typeof status === 'number' && (status === 429 || status >= 500)
    ? sourceUnavailable()
    : refuse('internal', 'The artifact source failed.');
}

export const ARTIFACT_SOURCES: WebCoreArtifactSources = {
  async chat(userId, chatId, kinds = []) {
    const reads = (kind: Kinds[number]) =>
      kinds.length === 0 || kinds.includes(kind);
    const [{ getOwnedChat }, { CoreApiError, getCoreFacade }] =
      await Promise.all([
        import('@/lib/cloud/cloud-service'),
        import('@/lib/agentic-core/core-facade'),
      ]);
    const core = getCoreFacade();
    try {
      const chat = await getOwnedChat(userId, chatId);
      if (chat === null) return null;
      const attachments = reads('attachment')
        ? await core.listSessionAttachmentRows(
            chat.accountId,
            chat.coreAgentSessionId,
          )
        : [];
      const deliverables: CoreDeliverableRef[] = [];
      let cursor: string | undefined;
      for (let page = 0; reads('file'); page += 1) {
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
  async workspace(userId, workspaceId, { adopt } = {}) {
    const [{ CloudNotFoundError }, { listCloudWorkspaceFiles }] =
      await Promise.all([
        import('@/lib/cloud/cloud-service'),
        import('@/lib/cloud/cloud-workspace-files'),
      ]);
    try {
      return await listCloudWorkspaceFiles({
        userId,
        workspaceId,
        ...(adopt === undefined ? {} : { adopt }),
      });
    } catch (error) {
      if (error instanceof CloudNotFoundError) return null;
      throw sourceFailure(error);
    }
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
