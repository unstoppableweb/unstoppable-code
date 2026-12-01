import { isResourceOwnerInContext } from '@canopy/ui-app/capability';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  AGENT_SHARE_SCOPES,
  type SharedAgentSummary,
} from '@canopy/protocol/agents';
import {
  COLLECTION_SHARE_SCOPES,
  type SharedCollectionComparisonDetail,
  type SharedCollectionDocument,
  type SharedCollectionItem,
  type SharedCollectionSummary,
} from '@canopy/protocol/collections';
import {
  API_PIPELINE_TRIGGER_TYPES,
  PIPELINE_EXECUTION_SCOPES,
  PIPELINE_SHARE_SCOPES,
  type PipelineApiItem,
} from '@canopy/protocol/pipelines';
import {
  isShareablePluginRef,
  type SharedPluginSummary,
} from '@canopy/protocol/plugins';
import { isResourceOwner } from '@canopy/protocol/resource-owner';
import {
  SKILL_SHARE_SCOPES,
  type SharedSkillSummary,
} from '@canopy/protocol/skills';
import {
  WORKSPACE_TEMPLATE_SHARE_AUDIENCES,
  type WorkspaceTemplateShareSummary,
} from '@canopy/protocol/workspace-templates';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  MARKETPLACE_PAGE_SIZE,
  SHARED_AGENTS_PATH,
  SHARED_COLLECTIONS_PATH,
  SHARED_PIPELINES_PATH,
  SHARED_PLUGINS_PATH,
  SHARED_PROJECT_TEMPLATES_PATH,
  SHARED_SKILLS_PATH,
  marketplaceFirstPagePath,
} from '@/lib/first-screen/first-screen-paths';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';
import type {
  RemoteControlCatalogFetcher,
  RemoteControlCatalogFirstScreen,
  RemoteControlCatalogPage,
} from './use-remote-control-catalog';

/**
 * The cloud lists behind the portal Marketplace's team and organization
 * shares, one per reusable type. Paths are backend-relative; see
 * `lib/backend-api/base.ts`. Each route answers with the rows the signed-in
 * member can read, so the Marketplace lists them with or without a desktop.
 */
const PAGE_SIZE = MARKETPLACE_PAGE_SIZE;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isOptionalNullableRecord(value: unknown): boolean {
  return value === undefined || value === null || isRecord(value);
}

/** Who shared a row: skills, collections and agents name an email too. */
function isShareActor(
  value: unknown,
): value is { id: string; name: string | null; email: string | null } {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    isNullableString(value.name) &&
    isNullableString(value.email)
  );
}

function isSharedSkillSummary(value: unknown): value is SharedSkillSummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.contentHash === 'string' &&
    SKILL_SHARE_SCOPES.some((scope) => scope === value.shareScope) &&
    isResourceOwner(value.owner) &&
    isShareActor(value.createdBy) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.canUpdate === 'boolean' &&
    typeof value.canDelete === 'boolean' &&
    (value.publicShare === null || isRecord(value.publicShare))
  );
}

function isPipelineOwner(value: unknown): value is PipelineApiItem['owner'] {
  if (!isResourceOwner(value)) return false;
  if (value.type === 'system' || typeof value.name !== 'string') return false;
  return value.type !== 'team' || isRecord(value.organization);
}

function isPipelineTriggerTypes(
  value: unknown,
): value is PipelineApiItem['triggerTypes'] {
  return (
    Array.isArray(value) &&
    value.every((item) =>
      API_PIPELINE_TRIGGER_TYPES.some((type) => type === item),
    )
  );
}

function isPipelineScopes(
  value: unknown,
): value is NonNullable<PipelineApiItem['scopes']> {
  return (
    Array.isArray(value) &&
    value.every((item) =>
      PIPELINE_EXECUTION_SCOPES.some((scope) => scope === item),
    )
  );
}

function isPipelineApiItem(value: unknown): value is PipelineApiItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.icon === 'string' &&
    typeof value.version === 'string' &&
    isPipelineTriggerTypes(value.triggerTypes) &&
    (value.scopes === undefined || isPipelineScopes(value.scopes)) &&
    isRecord(value.createdBy) &&
    typeof value.createdBy.id === 'string' &&
    typeof value.createdBy.name === 'string' &&
    PIPELINE_SHARE_SCOPES.some((scope) => scope === value.shareScope) &&
    isPipelineOwner(value.owner) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.canUpdate === 'boolean' &&
    typeof value.canDelete === 'boolean' &&
    isOptionalNullableRecord(value.publicShare)
  );
}

function isCollectionItemCounts(
  value: unknown,
): value is SharedCollectionSummary['itemCounts'] {
  return (
    isRecord(value) &&
    typeof value.skills === 'number' &&
    typeof value.plugins === 'number' &&
    typeof value.customSkills === 'number'
  );
}

function isSharedCollectionSummary(
  value: unknown,
): value is SharedCollectionSummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.contentHash === 'string' &&
    isCollectionItemCounts(value.itemCounts) &&
    COLLECTION_SHARE_SCOPES.some((scope) => scope === value.shareScope) &&
    isResourceOwner(value.owner) &&
    isShareActor(value.createdBy) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.canUpdate === 'boolean' &&
    typeof value.canDelete === 'boolean' &&
    isOptionalNullableRecord(value.publicShare)
  );
}

function isSharedCollectionItem(value: unknown): value is SharedCollectionItem {
  if (
    !isRecord(value) ||
    (value.required !== undefined && typeof value.required !== 'boolean')
  )
    return false;
  switch (value.type) {
    case 'skill':
      return isShareablePluginRef(value);
    case 'custom_skill':
      return (
        typeof value.skill_name === 'string' &&
        value.skill_name.trim().length > 0 &&
        typeof value.skillId === 'string' &&
        value.skillId.trim().length > 0 &&
        typeof value.contentHash === 'string' &&
        value.contentHash.trim().length > 0
      );
    case 'claude_plugin':
    case 'codex_plugin':
      return isShareablePluginRef(value);
    default:
      return false;
  }
}

function isSharedCollectionDocument(
  value: unknown,
): value is SharedCollectionDocument {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    Array.isArray(value.items) &&
    value.items.every(isSharedCollectionItem)
  );
}

function isSharedAgentSummary(value: unknown): value is SharedAgentSummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.modelId === 'string' &&
    typeof value.baseModel === 'string' &&
    typeof value.instructionsPreview === 'string' &&
    typeof value.contentHash === 'string' &&
    AGENT_SHARE_SCOPES.some((scope) => scope === value.shareScope) &&
    isResourceOwner(value.owner) &&
    isShareActor(value.createdBy) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.canUpdate === 'boolean' &&
    typeof value.canDelete === 'boolean' &&
    isOptionalNullableRecord(value.publicShare)
  );
}

function isSharedBy(
  value: unknown,
): value is { id: string; name: string | null } {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    isNullableString(value.name)
  );
}

const PLUGIN_SHARE_SCOPES: readonly SharedPluginSummary['shareScope'][] = [
  'private',
  'team',
  'organization',
];

function isSharedPluginSummary(value: unknown): value is SharedPluginSummary {
  return (
    isRecord(value) &&
    isResourceOwner(value.owner) &&
    PLUGIN_SHARE_SCOPES.some((scope) => scope === value.shareScope) &&
    isSharedBy(value.createdBy) &&
    typeof value.externalId === 'string' &&
    (value.canUpdate === undefined || typeof value.canUpdate === 'boolean') &&
    typeof value.refKey === 'string' &&
    isShareablePluginRef(value.ref) &&
    typeof value.name === 'string' &&
    isNullableString(value.description) &&
    typeof value.marketplaceOrigin === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    isOptionalNullableRecord(value.publicShare)
  );
}

function isWorkspaceTemplateShareSummary(
  value: unknown,
): value is WorkspaceTemplateShareSummary {
  return (
    isRecord(value) &&
    typeof value.externalId === 'string' &&
    typeof value.sharePath === 'string' &&
    typeof value.pinnedContentHash === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    WORKSPACE_TEMPLATE_SHARE_AUDIENCES.some(
      (audience) => audience === value.audience,
    ) &&
    isResourceOwner(value.owner) &&
    isSharedBy(value.createdBy) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

/**
 * `'me'` narrows a shared list to the signed-in account's own shares
 * ("Shared by me", CAN-4263). The server resolves `me`; the browser never
 * names an author.
 */
export type RemoteControlSharedAuthor = 'me';

function pageUrl(
  path: string,
  cursor: string | null,
  query?: string,
  createdBy?: RemoteControlSharedAuthor,
): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set('cursor', cursor);
  if (query) params.set('q', query);
  if (createdBy) params.set('createdBy', createdBy);
  return `${path}?${params.toString()}`;
}

function wholeListUrl(
  path: string,
  createdBy?: RemoteControlSharedAuthor,
): string {
  return createdBy ? `${path}?createdBy=${createdBy}` : path;
}

type ListBody = Record<string, unknown> | 'unavailable' | null;

/** The body of a list answer, `'unavailable'` for a 404, `null` on failure. */
function listBodyOf(status: number, body: unknown): ListBody {
  // No portal entitlement, or the kind's rollout flag is off for this
  // account: there is simply nothing shared to list.
  if (status === 404) return 'unavailable';
  if (status < 200 || status >= 300) return null;
  return isRecord(body) ? body : null;
}

async function readList(
  url: string,
  signal: AbortSignal | undefined,
): Promise<ListBody> {
  try {
    const response = await fetchBackendUrl(url, { signal });
    return listBodyOf(
      response.status,
      response.ok ? await response.json() : null,
    );
  } catch {
    return null;
  }
}

const UNAVAILABLE_PAGE = { items: [], nextCursor: null, unavailable: true };

function nextCursorOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads one page of a cursor-paged shared list. A row the member owns
 * personally (a `private` share, which is how the caller's own public links
 * are stored) belongs to the `/share` channel and has no Marketplace detail
 * page, so it is dropped here, as the automations list drops it.
 *
 * The server pages before those rows are dropped, so a page of only personal
 * rows is not the end of the list. The read continues until a page has a
 * share to show or the list ends: the All tab has no "Show more", so a share
 * behind a large personal library is reachable only if this read gets to it.
 */
/**
 * One answered page's shares, or `{ next }` when it held only personal rows
 * and the list continues there.
 */
function sharedPageOf<T extends { shareScope: string }>(
  body: ListBody,
  field: string,
  isItem: (value: unknown) => value is T,
  pageCursor: string | null,
): RemoteControlCatalogPage<T> | null | { readonly next: string } {
  if (body === null) return null;
  if (body === 'unavailable') return UNAVAILABLE_PAGE;
  const rows = body[field];
  const nextCursor = nextCursorOf(body.nextCursor);
  if (!Array.isArray(rows) || nextCursor === undefined) return null;
  const items: T[] = [];
  for (const row of rows) {
    if (!isItem(row)) return null;
    if (row.shareScope !== 'private') items.push(row);
  }
  if (items.length > 0 || nextCursor === null) return { items, nextCursor };
  // A cursor that does not advance would repeat this page forever.
  if (nextCursor === pageCursor) return { items, nextCursor: null };
  return { next: nextCursor };
}

async function readSharedPage<T extends { shareScope: string }>(
  path: string,
  field: string,
  isItem: (value: unknown) => value is T,
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<T> | null> {
  let pageCursor = cursor;
  for (;;) {
    const page = sharedPageOf(
      await readList(pageUrl(path, pageCursor, query, createdBy), signal),
      field,
      isItem,
      pageCursor,
    );
    if (page === null || !('next' in page)) return page;
    pageCursor = page.next;
  }
}

/** A shared list's first page from the first screen; see `useRemoteControlCatalog`. */
function sharedFirstScreen<T extends { shareScope: string }>(
  path: string,
  field: string,
  isItem: (value: unknown) => value is T,
): RemoteControlCatalogFirstScreen<T> {
  return {
    path: marketplaceFirstPagePath(path),
    pageOf: (read: FirstScreenRead) => {
      const page = sharedPageOf(
        listBodyOf(read.status, read.body),
        field,
        isItem,
        null,
      );
      return page !== null && 'next' in page ? undefined : page;
    },
  };
}

/** `GET /api/account/skills/shared`: reads `skills` and `nextCursor`. */
export function fetchRemoteControlSharedSkills(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<SharedSkillSummary> | null> {
  return readSharedPage(
    SHARED_SKILLS_PATH,
    'skills',
    isSharedSkillSummary,
    cursor,
    signal,
    query,
    createdBy,
  );
}

/** Existing detail routes provide the current canonical mutation verdict. */
export async function fetchRemoteControlSharedSkillForShare(
  skillId: string,
  apiNamespace: string,
): Promise<SharedSkillSummary | null> {
  const body = await readList(
    `/v1/${encodeURIComponent(apiNamespace)}/skills/${encodeURIComponent(skillId)}`,
    undefined,
  );
  return isSharedSkillSummary(body) ? body : null;
}

export async function fetchRemoteControlSharedPluginForShare(
  pluginId: string,
  apiNamespace: string,
): Promise<SharedPluginSummary | null> {
  const body = await readList(
    `/v1/${encodeURIComponent(apiNamespace)}/plugins/${encodeURIComponent(pluginId)}`,
    undefined,
  );
  return isSharedPluginSummary(body) ? body : null;
}

/**
 * One shared collection with its live document, through the same detail
 * route the desktop reads. Null when the share is gone, unreadable, or the
 * answer is malformed.
 */
export async function fetchRemoteControlSharedCollectionDetail(
  collectionId: string,
): Promise<SharedCollectionComparisonDetail | null> {
  const body = await readList(
    `${SHARED_COLLECTIONS_PATH}/${encodeURIComponent(collectionId)}`,
    undefined,
  );
  if (
    !isRecord(body) ||
    typeof body.id !== 'string' ||
    !body.id.trim() ||
    typeof body.contentHash !== 'string' ||
    !body.contentHash.trim() ||
    !isSharedCollectionDocument(body.collection)
  )
    return null;
  return {
    id: body.id,
    contentHash: body.contentHash,
    collection: body.collection,
  };
}

/** `GET /api/account/pipelines/shared`: reads `data` and `nextCursor`. */
export function fetchRemoteControlSharedPipelines(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<PipelineApiItem> | null> {
  return readSharedPage(
    SHARED_PIPELINES_PATH,
    'data',
    isPipelineApiItem,
    cursor,
    signal,
    query,
    createdBy,
  );
}

/** `GET /api/account/collections/shared`: reads `collections` and `nextCursor`. */
export function fetchRemoteControlSharedCollections(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<SharedCollectionSummary> | null> {
  return readSharedPage(
    SHARED_COLLECTIONS_PATH,
    'collections',
    isSharedCollectionSummary,
    cursor,
    signal,
    query,
    createdBy,
  );
}

/**
 * `GET /api/account/agents/shared`: reads `agents` and `nextCursor`. The
 * route answers 404 while the shared agents rollout flag is off, which comes
 * back as an unavailable page.
 */
export function fetchRemoteControlSharedAgents(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<SharedAgentSummary> | null> {
  return readSharedPage(
    SHARED_AGENTS_PATH,
    'agents',
    isSharedAgentSummary,
    cursor,
    signal,
    query,
    createdBy,
  );
}

/**
 * `GET /api/account/plugins/shared`: reads `data`. The list is not paged or
 * searched on the server, so it is always the whole page.
 */
export async function fetchRemoteControlSharedPlugins(
  _cursor: string | null,
  signal: AbortSignal | undefined,
  _query?: string,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<SharedPluginSummary> | null> {
  return sharedPluginsPageOf(
    await readList(wholeListUrl(SHARED_PLUGINS_PATH, createdBy), signal),
  );
}

function sharedPluginsPageOf(
  body: ListBody,
): RemoteControlCatalogPage<SharedPluginSummary> | null {
  if (body === null) return null;
  if (body === 'unavailable') return UNAVAILABLE_PAGE;
  const rows = body.data;
  if (!Array.isArray(rows)) return null;
  const items: SharedPluginSummary[] = [];
  for (const row of rows) {
    if (!isSharedPluginSummary(row)) return null;
    if (row.shareScope !== 'private') items.push(row);
  }
  return { items, nextCursor: null };
}

/**
 * `GET /api/account/project-templates/shared`: reads `shares`. The caller's
 * own public links are in the answer too; only the team and organization
 * shares are Marketplace rows. Not paged or searched on the server.
 */
export async function fetchRemoteControlSharedProjectTemplates(
  _cursor: string | null,
  signal: AbortSignal | undefined,
  _query?: string,
  createdBy?: RemoteControlSharedAuthor,
): Promise<RemoteControlCatalogPage<WorkspaceTemplateShareSummary> | null> {
  return sharedProjectTemplatesPageOf(
    await readList(
      wholeListUrl(SHARED_PROJECT_TEMPLATES_PATH, createdBy),
      signal,
    ),
  );
}

function sharedProjectTemplatesPageOf(
  body: ListBody,
): RemoteControlCatalogPage<WorkspaceTemplateShareSummary> | null {
  if (body === null) return null;
  if (body === 'unavailable') return UNAVAILABLE_PAGE;
  const rows = body.shares;
  if (!Array.isArray(rows)) return null;
  const items: WorkspaceTemplateShareSummary[] = [];
  for (const row of rows) {
    if (!isWorkspaceTemplateShareSummary(row)) return null;
    if (row.audience !== 'PUBLIC') items.push(row);
  }
  return { items, nextCursor: null };
}

/**
 * Each shared list's first page from the server-rendered first screen. A
 * function, not module constants, so a page that imports this module for its
 * readers alone ships none of it.
 */
export function sharedCatalogFirstScreens(): {
  readonly skills: RemoteControlCatalogFirstScreen<SharedSkillSummary>;
  readonly pipelines: RemoteControlCatalogFirstScreen<PipelineApiItem>;
  readonly collections: RemoteControlCatalogFirstScreen<SharedCollectionSummary>;
  readonly agents: RemoteControlCatalogFirstScreen<SharedAgentSummary>;
  readonly plugins: RemoteControlCatalogFirstScreen<SharedPluginSummary>;
  readonly templates: RemoteControlCatalogFirstScreen<WorkspaceTemplateShareSummary>;
} {
  return {
    skills: sharedFirstScreen(
      SHARED_SKILLS_PATH,
      'skills',
      isSharedSkillSummary,
    ),
    pipelines: sharedFirstScreen(
      SHARED_PIPELINES_PATH,
      'data',
      isPipelineApiItem,
    ),
    collections: sharedFirstScreen(
      SHARED_COLLECTIONS_PATH,
      'collections',
      isSharedCollectionSummary,
    ),
    agents: sharedFirstScreen(
      SHARED_AGENTS_PATH,
      'agents',
      isSharedAgentSummary,
    ),
    plugins: {
      path: SHARED_PLUGINS_PATH,
      pageOf: (read) => sharedPluginsPageOf(listBodyOf(read.status, read.body)),
    },
    templates: {
      path: SHARED_PROJECT_TEMPLATES_PATH,
      pageOf: (read) =>
        sharedProjectTemplatesPageOf(listBodyOf(read.status, read.body)),
    },
  };
}

/** Skip pages with no rows for this context so later Personal rows remain reachable. */
export function scopeRemoteControlCatalog<T extends { owner?: ResourceOwner }>(
  fetchPage: RemoteControlCatalogFetcher<T>,
  context: WorkspaceContext | undefined,
  personalOrganizationId: string | null,
): RemoteControlCatalogFetcher<T> {
  return async (cursor, signal, query) => {
    const visited = new Set<string | null>();
    let next = cursor;
    do {
      if (signal?.aborted || visited.has(next)) return null;
      visited.add(next);
      const page = await fetchPage(next, signal, query);
      if (!page) return null;
      const items = page.items.filter(
        (item) =>
          context === undefined ||
          (item.owner &&
            isResourceOwnerInContext(
              item.owner,
              context,
              personalOrganizationId,
            )),
      );
      if (items.length || page.nextCursor === null || page.unavailable)
        return { ...page, items };
      next = page.nextCursor;
    } while (true);
  };
}

/**
 * A catalog's first page from the first screen, as `scopeRemoteControlCatalog`
 * would read it for this context: the server read it unscoped, so its rows
 * are narrowed the same way. When nothing on that page is in the context and
 * more pages follow, the page stands for nothing and the catalog reads the
 * scoped first page itself.
 */
export function scopeRemoteControlCatalogFirstScreen<
  T extends { owner?: ResourceOwner },
>(
  firstScreen: RemoteControlCatalogFirstScreen<T>,
  context: WorkspaceContext | undefined,
  personalOrganizationId: string | null,
): RemoteControlCatalogFirstScreen<T> {
  if (context === undefined) return firstScreen;
  return {
    path: firstScreen.path,
    pageOf: (read) => {
      const page = firstScreen.pageOf(read);
      if (page === null || page === undefined) return page;
      const items = page.items.filter(
        (item) =>
          item.owner !== undefined &&
          isResourceOwnerInContext(item.owner, context, personalOrganizationId),
      );
      if (items.length === 0 && page.nextCursor !== null && !page.unavailable)
        return undefined;
      return { ...page, items };
    },
  };
}
