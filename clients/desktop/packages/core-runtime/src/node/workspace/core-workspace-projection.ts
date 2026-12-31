import { isDeepStrictEqual } from 'node:util';
import {
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS,
  CoreWorkspaceSchema,
  hasHostAbsolutePath,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type CoreWorkspace,
  type CoreWorktree,
} from '@canopy/protocol/canopy-core';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { CanopyOperationError } from '../../runtime/errors';
import type { W5Resource } from '../w5/commit-log';
import type {
  StoredWorkspaceIndexFields,
  WorkspaceIndexAuthority,
} from '../w5/workspace-index-repository';
import type {
  CoreReadSnapshotBinding,
  CoreReadSnapshotOperation,
} from './core-workspace-read-snapshots';

export type CoreWorkspaceReadAuthority = WorkspaceIndexAuthority;

export type CoreWorkspaceReadFilter =
  | 'workspace-scope'
  | 'worktree-scope'
  | 'organization'
  | 'recently-removed'
  | 'unreadable-entries'
  | 'unprojected'
  | 'fallback'
  | 'possibly-stale'
  | 'page';

export type CoreWorkspaceExternalField = 'repositorySources';

export type CoreWorkspaceFilters = readonly (
  | CoreWorkspaceReadFilter
  | false
  | undefined
)[];

export interface CoreWorkspaceResourceProjection {
  resource: W5Resource;
  filters?: CoreWorkspaceFilters;
  external?: readonly CoreWorkspaceExternalField[];
}

export const CORE_WORKSPACE_DEFAULT_PAGE_SIZE = 100;

export function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function unavailableScope(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    retry: { kind: 'never' },
  });
}

export function workspaceNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'Workspace not found.',
    retry: { kind: 'never' },
  });
}

export function worktreeNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'Worktree not found.',
    retry: { kind: 'never' },
  });
}

export function differentListing(): CanopyOperationError {
  return invalidArgument(
    'This list cursor belongs to a different listing. Repeat the scope and page size it was issued for.',
  );
}

function ambiguousWorktree(): CanopyOperationError {
  return invalidArgument('Workspace scope required for ambiguous worktree ID.');
}

export function unservedCoreWorkspaceRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Desktop workspaces do not serve this revision.',
    details: { unsupported: ['revision'], reason: 'unserved' },
    retry: {
      kind: 'after_refresh',
      resource: 'core.runtime.manifest.get',
    },
  });
}

export function workspaceStorageUnavailable(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        'Workspace storage is temporarily unavailable. Try again in a moment.',
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

export function checkCoreWorkspaceAuthority(
  scope: CanopyWorkspaceScope | undefined,
  authorityId: string,
): void {
  if (
    scope?.targetId !== undefined ||
    (scope?.authorityId !== undefined && scope.authorityId !== authorityId)
  )
    throw unavailableScope(
      'The selected workspace authority or target is unavailable.',
    );
}

export function checkCoreWorkspaceScope(scope?: CanopyWorkspaceScope): void {
  if (
    scope?.worktreeId !== undefined ||
    scope?.chatId !== undefined ||
    scope?.operationId !== undefined ||
    scope?.executionId !== undefined ||
    scope?.repoId !== undefined
  )
    throw unavailableScope('The selected workspace scope is unavailable.');
}

export function checkCoreWorkspaceIdSpelling(workspaceId?: string): void {
  if (workspaceId !== undefined && hasHostAbsolutePath(workspaceId))
    throw invalidArgument('Workspace ids cannot be host paths.');
}

export function checkCoreWorktreeScope(scope?: CanopyWorkspaceScope): void {
  if (
    scope?.chatId !== undefined ||
    scope?.operationId !== undefined ||
    scope?.executionId !== undefined ||
    scope?.repoId !== undefined
  )
    throw unavailableScope('The selected worktree scope is unavailable.');
}

export function checkCoreWorktreeWorkspaceIdSpelling(
  workspaceId: string,
): void {
  if (
    workspaceId === '.' ||
    workspaceId === '..' ||
    workspaceId.includes('/') ||
    workspaceId.includes('\\')
  )
    throw worktreeNotFound();
}

export function checkCoreWorkspaceListParams(
  params: { scope?: CanopyWorkspaceScope },
  authorityId: string,
): void {
  checkCoreWorkspaceAuthority(params.scope, authorityId);
  checkCoreWorkspaceScope(params.scope);
  checkCoreWorkspaceIdSpelling(params.scope?.workspaceId);
}

export function checkCoreWorkspaceGetParams(
  params: { workspaceId: string; scope?: CanopyWorkspaceScope },
  authorityId: string,
): void {
  checkCoreWorkspaceAuthority(params.scope, authorityId);
  checkCoreWorkspaceScope(params.scope);
  checkCoreWorkspaceIdSpelling(params.workspaceId);
  checkCoreWorkspaceIdSpelling(params.scope?.workspaceId);
  if (
    params.scope?.workspaceId !== undefined &&
    params.scope.workspaceId !== params.workspaceId
  )
    throw workspaceNotFound();
}

export function checkCoreWorktreeListParams(
  params: { scope?: CanopyWorkspaceScope },
  authorityId: string,
): void {
  checkCoreWorkspaceAuthority(params.scope, authorityId);
  checkCoreWorktreeScope(params.scope);
  if (params.scope?.workspaceId)
    checkCoreWorktreeWorkspaceIdSpelling(params.scope.workspaceId);
}

export function checkCoreWorktreeGetParams(
  params: { worktreeId: string; scope?: CanopyWorkspaceScope },
  authorityId: string,
): void {
  checkCoreWorkspaceAuthority(params.scope, authorityId);
  checkCoreWorktreeScope(params.scope);
  if (
    params.scope?.worktreeId !== undefined &&
    params.scope.worktreeId !== params.worktreeId
  )
    throw worktreeNotFound();
  if (params.scope?.workspaceId)
    checkCoreWorktreeWorkspaceIdSpelling(params.scope.workspaceId);
}

type CoreWorkspaceTypedFields = Pick<
  CoreWorkspace,
  | 'color'
  | 'pinned'
  | 'collapsed'
  | 'itemSortMode'
  | 'activitySectionOrder'
  | 'alwaysShow'
  | 'startPage'
  | 'issueTracker'
>;

export type CoreWorkspaceType = 'single-repo' | 'multi-repo' | 'cowork';

export interface CoreWorkspaceIndexEntry {
  readonly id: string;
  readonly name: string;
  readonly type: CoreWorkspaceType;
  readonly color?: string;
  readonly collapsed?: boolean;
  readonly pinned?: boolean;
  readonly activitySectionOrder?: readonly string[];
}

export interface CoreWorkspaceManifestFields {
  readonly itemSortMode?: string;
  readonly alwaysShow?: boolean;
  readonly startPage?: unknown;
  readonly issueTracker?: unknown;
}

export type StoredWorkspaceManifestFields = Readonly<
  Partial<Record<keyof CoreWorkspaceManifestFields, unknown>>
>;

const TYPED_FIELD_SCHEMAS = CoreWorkspaceSchema.shape;
const ACTIVITY_SECTION_IDS: readonly string[] =
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS;

export function normalizeCoreWorkspaceActivitySectionOrder(
  value: unknown,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const normalized = entries.filter(
    (entry): entry is string =>
      typeof entry === 'string' && ACTIVITY_SECTION_IDS.includes(entry),
  );
  return normalized.length > 0 ? normalized : undefined;
}

interface FieldSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

function storedValue<T>(schema: FieldSchema<T>, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success && isDeepStrictEqual(parsed.data, value)
    ? parsed.data
    : undefined;
}

function fieldSource(
  stored: unknown,
  read: unknown,
  whenUnset?: unknown,
): unknown {
  if (stored !== undefined) return stored;
  return read === undefined ? whenUnset : read;
}

function isProjectColor(color: string): boolean {
  return PROJECT_COLORS.some((candidate) => candidate === color);
}

function indexTypedFields(
  index: CoreWorkspaceIndexEntry,
  stored: StoredWorkspaceIndexFields | undefined,
): CoreWorkspaceTypedFields {
  const fields: CoreWorkspaceTypedFields = {};
  const color = storedValue(
    TYPED_FIELD_SCHEMAS.color,
    fieldSource(stored?.color, index.color),
  );
  if (color !== undefined && isProjectColor(color)) fields.color = color;
  const pinned = storedValue(
    TYPED_FIELD_SCHEMAS.pinned,
    fieldSource(stored?.pinned, index.pinned, false),
  );
  if (pinned !== undefined) fields.pinned = pinned;
  const collapsed = storedValue(
    TYPED_FIELD_SCHEMAS.collapsed,
    fieldSource(stored?.collapsed, index.collapsed),
  );
  if (collapsed !== undefined) fields.collapsed = collapsed;
  if (index.type === 'cowork') return fields;
  const order = fieldSource(
    stored?.activitySectionOrder,
    index.activitySectionOrder,
    [],
  );
  const sections = storedValue(
    TYPED_FIELD_SCHEMAS.activitySectionOrder,
    Array.isArray(order) ? Array.from(new Set(order)) : order,
  );
  if (sections !== undefined) fields.activitySectionOrder = sections;
  return fields;
}

function manifestTypedFields(
  type: CoreWorkspaceType,
  manifest: CoreWorkspaceManifestFields,
  stored: StoredWorkspaceManifestFields | undefined,
): CoreWorkspaceTypedFields {
  const fields: CoreWorkspaceTypedFields = {};
  const sortMode = storedValue(
    TYPED_FIELD_SCHEMAS.itemSortMode,
    fieldSource(stored?.itemSortMode, manifest.itemSortMode),
  );
  if (sortMode !== undefined) fields.itemSortMode = sortMode;
  const alwaysShow = storedValue(
    TYPED_FIELD_SCHEMAS.alwaysShow,
    fieldSource(stored?.alwaysShow, manifest.alwaysShow),
  );
  if (alwaysShow !== undefined) fields.alwaysShow = alwaysShow;
  const issueTracker = storedValue(
    TYPED_FIELD_SCHEMAS.issueTracker,
    fieldSource(stored?.issueTracker, manifest.issueTracker, null),
  );
  if (issueTracker !== undefined) fields.issueTracker = issueTracker;
  if (type === 'cowork') return fields;
  const page = fieldSource(stored?.startPage, manifest.startPage);
  const startPage =
    page === undefined
      ? { kind: 'inherit' as const }
      : page === null || isProjectStartPage(page)
        ? storedValue(TYPED_FIELD_SCHEMAS.startPage, page)
        : undefined;
  if (startPage !== undefined) fields.startPage = startPage;
  return fields;
}

export interface CoreWorkspaceProvenManifest {
  readonly fields: CoreWorkspaceManifestFields;
  readonly stored?: StoredWorkspaceManifestFields;
}

export function projectCoreWorkspaceTypedFields(
  index: CoreWorkspaceIndexEntry,
  indexStored: StoredWorkspaceIndexFields | undefined,
  manifest: CoreWorkspaceProvenManifest | undefined,
): CoreWorkspaceTypedFields {
  return {
    ...indexTypedFields(index, indexStored),
    ...(manifest
      ? manifestTypedFields(index.type, manifest.fields, manifest.stored)
      : {}),
  };
}

const MAX_REPO_ID_LENGTH = 512;
const MAX_REMOTE_URL_LENGTH = 4096;

function isScpStyleRemote(value: string): boolean {
  return !value.includes('://') && /^[^:@/\s]+@[^:/\s]+:[^?#\s]+$/.test(value);
}

export function sanitizeRemoteUrl(
  remoteUrl: string | null | undefined,
): string | null {
  const trimmed = remoteUrl?.trim();
  if (!trimmed || /^(?:\/|~\/|[a-zA-Z]:|\\\\)/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'file:' || !url.hostname) return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return isScpStyleRemote(trimmed) && trimmed.split('@', 1)[0] === 'git'
      ? trimmed
      : null;
  }
}

export interface CoreWorkspaceRepositoryRead {
  readonly id: string;
  readonly manifestUrl?: string | null;
}

export function projectRepositorySources(
  repos: readonly CoreWorkspaceRepositoryRead[],
): CoreWorkspace['repositorySources'] {
  if (repos.some((repo) => repo.id.length > MAX_REPO_ID_LENGTH))
    throw invalidArgument('Workspace repository id exceeds 512 characters.');
  return repos.flatMap((repo) => {
    const remoteUrl = sanitizeRemoteUrl(repo.manifestUrl);
    return remoteUrl &&
      remoteUrl.length <= MAX_REMOTE_URL_LENGTH &&
      !hasHostAbsolutePath(remoteUrl)
      ? [{ repoId: repo.id, remoteUrl }]
      : [];
  });
}

export function sourceOverlayFields(manifest: {
  readonly type?: string;
  readonly sourceRepoPath?: string;
}): CoreWorkspaceExternalField[] {
  return manifest.type !== 'single-repo' &&
    manifest.sourceRepoPath !== undefined
    ? ['repositorySources']
    : [];
}

export interface CoreWorktreeRow {
  readonly uuid: string;
  readonly displayName?: string;
  readonly branchName: string;
  readonly createdAt: string;
  readonly label?: string;
  readonly healthIssue?: unknown;
  readonly setupPhase?: unknown;
  readonly trackedBaseBranch?: string | null;
}

export function projectCoreWorktree(
  workspaceId: string,
  row: CoreWorktreeRow,
): CoreWorktree {
  return {
    worktreeId: row.uuid,
    workspaceId,
    name: row.label || row.branchName,
    uuid: row.uuid,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    state: row.healthIssue
      ? 'error'
      : row.setupPhase === 'git-pending'
        ? 'creating'
        : 'ready',
    baseBranch: row.trackedBaseBranch ?? null,
    branch: row.branchName,
    createdAt: row.createdAt,
  };
}

export function projectCoreWorkspace(input: {
  index: CoreWorkspaceIndexEntry;
  indexStored?: StoredWorkspaceIndexFields;
  repositories: readonly CoreWorkspaceRepositoryRead[];
  manifest?: CoreWorkspaceProvenManifest;
}): CoreWorkspace {
  const { index } = input;
  return {
    workspaceId: index.id,
    name: index.name,
    kind: index.type === 'cowork' ? 'cowork' : 'git',
    repositorySources: projectRepositorySources(input.repositories),
    settings: {},
    ...projectCoreWorkspaceTypedFields(
      index,
      input.indexStored,
      input.manifest,
    ),
  };
}

export function withRevision<T extends object>(item: T, revision?: number): T {
  return revision === undefined ? item : { ...item, revision };
}

export function coreWorkspaceResourceKey(resource: W5Resource): string {
  switch (resource.kind) {
    case 'workspaces':
      return 'workspaces';
    case 'workspace':
      return `workspace:${resource.workspaceId}`;
    case 'worktrees':
      return `worktrees:${resource.workspaceId}`;
    case 'worktree':
      return `worktree:${resource.workspaceId}/${resource.worktreeId}`;
  }
}

export function manifestFilters(
  authority: CoreWorkspaceReadAuthority | undefined,
): CoreWorkspaceFilters {
  return [authority !== 'ok' && authority !== 'absent' && 'fallback'];
}

export function listFilters(
  authority: CoreWorkspaceReadAuthority | undefined,
  recentlyRemoved: boolean,
): CoreWorkspaceFilters {
  return [
    recentlyRemoved && 'recently-removed',
    authority === 'partial' && 'unreadable-entries',
    (authority === undefined || authority === 'unreadable') && 'fallback',
  ];
}

export function sidebarFilters(
  sidebar: Pick<
    CoreWorkspaceSidebarRead,
    'indexAuthority' | 'indexedWorkspaceIds' | 'unprojected' | 'workspaces'
  >,
): CoreWorkspaceFilters {
  const index = sidebar.indexAuthority;
  return [
    (sidebar.indexedWorkspaceIds === undefined ||
      sidebar.workspaces.length < sidebar.indexedWorkspaceIds.length ||
      sidebar.unprojected === true) &&
      'unprojected',
    index === 'partial' && 'unreadable-entries',
    (index === undefined || index === 'unreadable') && 'fallback',
  ];
}

export function isPartialPage(total: number, pageSize: number): boolean {
  return total > pageSize;
}

export type CoreWorkspaceListPage<Item> = {
  items: Item[];
  nextCursor: string | null;
  collectionRevision?: number;
};

export function listPage<Item>(
  pinned: { readonly items: Item[]; readonly collectionRevision?: number },
  offset: number,
  pageSize: number,
  nextCursor: string | null,
): CoreWorkspaceListPage<Item> {
  return {
    items: pinned.items.slice(offset, offset + pageSize),
    nextCursor,
    ...(pinned.collectionRevision === undefined
      ? {}
      : { collectionRevision: pinned.collectionRevision }),
  };
}

export function listBinding(
  operation: CoreReadSnapshotOperation,
  params: { scope?: CanopyWorkspaceScope; pageSize?: number },
  caller?: CanopyCallerDescriptor,
): CoreReadSnapshotBinding {
  return {
    operation,
    scope: {
      workspaceId: params.scope?.workspaceId,
      organizationId: params.scope?.organizationId,
      worktreeId: params.scope?.worktreeId,
    },
    pageSize: params.pageSize ?? CORE_WORKSPACE_DEFAULT_PAGE_SIZE,
    ...(caller ? { caller } : {}),
  };
}

export interface CoreWorkspaceSidebarWorkspace<
  Row extends CoreWorktreeRow = CoreWorktreeRow,
> {
  readonly index: CoreWorkspaceIndexEntry;
  readonly indexStored?: StoredWorkspaceIndexFields;
  readonly manifestAuthority?: CoreWorkspaceReadAuthority;
  readonly manifest?: CoreWorkspaceProvenManifest;
  readonly organizationId?: string;
  readonly repositories: readonly CoreWorkspaceRepositoryRead[];
  readonly sourceRepoPath?: string;
  readonly worktrees?: CoreWorktreeListRead<Row>;
}

export interface CoreWorkspaceSidebarRead<
  Row extends CoreWorktreeRow = CoreWorktreeRow,
> {
  readonly indexAuthority?: CoreWorkspaceReadAuthority;
  readonly indexedWorkspaceIds?: readonly string[];
  readonly unprojected?: boolean;
  readonly workspaces: readonly CoreWorkspaceSidebarWorkspace<Row>[];
}

export interface CoreWorkspaceIndexRead {
  readonly entry: CoreWorkspaceIndexEntry;
  readonly stored?: StoredWorkspaceIndexFields;
}

export interface CoreWorkspaceManifestRead {
  readonly authority?: CoreWorkspaceReadAuthority;
  readonly type: CoreWorkspaceType;
  readonly sourceRepoPath?: string;
  readonly repositories: readonly CoreWorkspaceRepositoryRead[];
  readonly organizationId?: string;
  readonly fields: CoreWorkspaceManifestFields;
  readonly stored?: StoredWorkspaceManifestFields;
}

export interface CoreWorktreeListRead<
  Row extends CoreWorktreeRow = CoreWorktreeRow,
> {
  readonly rows: readonly Row[];
  readonly authority?: CoreWorkspaceReadAuthority;
  readonly recentlyRemoved: boolean;
}

export interface CoreWorkspaceProjectionReads {
  readSidebar(): Promise<CoreWorkspaceSidebarRead>;
  readIndexEntry(workspaceId: string): Promise<CoreWorkspaceIndexRead | null>;
  readManifest(workspaceId: string): Promise<CoreWorkspaceManifestRead>;
  readWorktrees(workspaceId: string): Promise<CoreWorktreeListRead>;
}

export interface CoreWorkspaceProjected<Result> {
  readonly result: Result;
  readonly filters: CoreWorkspaceFilters;
  readonly resources: readonly CoreWorkspaceResourceProjection[];
}

export interface CoreWorkspaceProjectedRow<Item> {
  readonly item: Item;
  readonly resource: W5Resource;
}

export interface CoreWorkspaceProjectedList<Item> {
  readonly rows: readonly CoreWorkspaceProjectedRow<Item>[];
  readonly collection?: W5Resource;
}

export interface CoreWorkspaceSelection<Result> {
  readonly filters: CoreWorkspaceFilters;
  readonly resources: readonly CoreWorkspaceResourceProjection[];
  project(): Result;
}

export interface CoreWorkspaceListSelection<
  Item,
> extends CoreWorkspaceSelection<CoreWorkspaceProjectedList<Item>> {
  readonly total: number;
}

function projectSelection<Result>(
  selection: CoreWorkspaceSelection<Result>,
): CoreWorkspaceProjected<Result> {
  return {
    filters: selection.filters,
    resources: selection.resources,
    result: selection.project(),
  };
}

export type CoreWorkspaceRevisions = ReadonlyMap<string, number>;

export function publishCoreWorkspaceList<Item extends object>(
  list: CoreWorkspaceProjectedList<Item>,
  revisions: CoreWorkspaceRevisions,
): { items: Item[]; collectionRevision?: number } {
  const collectionRevision =
    list.collection && revisions.get(coreWorkspaceResourceKey(list.collection));
  return {
    items: list.rows.map(({ item, resource }) =>
      withRevision(item, revisions.get(coreWorkspaceResourceKey(resource))),
    ),
    ...(collectionRevision === undefined ? {} : { collectionRevision }),
  };
}

export function publishCoreWorkspaceItem<Item extends object>(
  row: CoreWorkspaceProjectedRow<Item>,
  revisions: CoreWorkspaceRevisions,
): Item {
  return withRevision(
    row.item,
    revisions.get(coreWorkspaceResourceKey(row.resource)),
  );
}

function worktreeResource(
  workspaceId: string,
  worktreeId: string,
): CoreWorkspaceResourceProjection {
  return { resource: { kind: 'worktree', workspaceId, worktreeId } };
}

function listedWorkspace(
  workspace: CoreWorkspaceSidebarWorkspace,
): CoreWorkspace {
  return projectCoreWorkspace({
    index: workspace.index,
    indexStored: workspace.indexStored,
    repositories:
      workspace.index.type === 'multi-repo' ? workspace.repositories : [],
    manifest: workspace.manifest,
  });
}

export function selectCoreWorkspaceList(
  sidebar: CoreWorkspaceSidebarRead,
  scope: CanopyWorkspaceScope | undefined,
  pageSize: number,
): CoreWorkspaceListSelection<CoreWorkspace> {
  const workspaces = sidebar.workspaces.filter(
    ({ index, organizationId }) =>
      (scope?.workspaceId === undefined || index.id === scope.workspaceId) &&
      (scope?.organizationId === undefined ||
        organizationId === scope.organizationId),
  );
  const filters: CoreWorkspaceFilters = [
    scope?.workspaceId !== undefined && 'workspace-scope',
    scope?.organizationId !== undefined && 'organization',
    ...sidebarFilters(sidebar),
  ];
  const collection: W5Resource = { kind: 'workspaces' };
  return {
    total: workspaces.length,
    filters: [...filters, isPartialPage(workspaces.length, pageSize) && 'page'],
    resources: [
      { resource: collection, filters },
      ...workspaces.map((workspace): CoreWorkspaceResourceProjection => ({
        resource: { kind: 'workspace', workspaceId: workspace.index.id },
        filters: manifestFilters(workspace.manifestAuthority),
        external:
          workspace.index.type === 'multi-repo'
            ? sourceOverlayFields({
                type: workspace.index.type,
                sourceRepoPath: workspace.sourceRepoPath,
              })
            : [],
      })),
    ],
    project: () => ({
      collection,
      rows: workspaces.map((workspace) => ({
        item: listedWorkspace(workspace),
        resource: { kind: 'workspace', workspaceId: workspace.index.id },
      })),
    }),
  };
}

export async function projectCoreWorkspaceList(
  reads: Pick<CoreWorkspaceProjectionReads, 'readSidebar'>,
  scope: CanopyWorkspaceScope | undefined,
  pageSize: number,
): Promise<CoreWorkspaceProjected<CoreWorkspaceProjectedList<CoreWorkspace>>> {
  return projectSelection(
    selectCoreWorkspaceList(await reads.readSidebar(), scope, pageSize),
  );
}

export function coreWorkspaceGetResources(
  workspaceId: string,
  manifest: {
    readonly authority?: CoreWorkspaceReadAuthority;
    readonly type?: string;
    readonly sourceRepoPath?: string;
  },
): CoreWorkspaceResourceProjection[] {
  return [
    {
      resource: { kind: 'workspace', workspaceId },
      filters: manifestFilters(manifest.authority),
      external: sourceOverlayFields(manifest),
    },
  ];
}

export function checkCoreWorkspaceOrganization(
  scope: CanopyWorkspaceScope | undefined,
  organizationId: string | undefined,
): void {
  if (
    scope?.organizationId !== undefined &&
    organizationId !== scope.organizationId
  )
    throw workspaceNotFound();
}

export function projectCoreWorkspaceGetRow(
  indexRead: CoreWorkspaceIndexRead,
  manifest: Pick<
    CoreWorkspaceManifestRead,
    'authority' | 'repositories' | 'fields' | 'stored'
  >,
): CoreWorkspaceProjectedRow<CoreWorkspace> {
  const proven =
    manifest.authority === undefined || manifest.authority === 'ok';
  return {
    resource: { kind: 'workspace', workspaceId: indexRead.entry.id },
    item: projectCoreWorkspace({
      index: indexRead.entry,
      indexStored: indexRead.stored,
      repositories: manifest.repositories,
      ...(proven
        ? { manifest: { fields: manifest.fields, stored: manifest.stored } }
        : {}),
    }),
  };
}

export async function projectCoreWorkspaceGet(
  reads: Pick<CoreWorkspaceProjectionReads, 'readIndexEntry' | 'readManifest'>,
  workspaceId: string,
  scope: CanopyWorkspaceScope | undefined,
): Promise<CoreWorkspaceProjected<CoreWorkspaceProjectedRow<CoreWorkspace>>> {
  const indexRead = await reads.readIndexEntry(workspaceId);
  if (!indexRead) throw workspaceNotFound();
  const manifest = await reads.readManifest(workspaceId);
  checkCoreWorkspaceOrganization(scope, manifest.organizationId);
  return {
    filters: [],
    resources: coreWorkspaceGetResources(workspaceId, manifest),
    result: projectCoreWorkspaceGetRow(indexRead, manifest),
  };
}

async function checkWorktreeWorkspace(
  reads: Pick<CoreWorkspaceProjectionReads, 'readIndexEntry'>,
  workspaceId: string,
): Promise<void> {
  if (!(await reads.readIndexEntry(workspaceId))) throw worktreeNotFound();
}

function isListedForWorktrees(
  workspace: CoreWorkspaceSidebarWorkspace<CoreWorktreeRow>,
  organizationId: string | undefined,
): boolean {
  return (
    workspace.index.type !== 'cowork' &&
    (organizationId === undefined ||
      workspace.organizationId === organizationId)
  );
}

export function selectCoreWorkspaceWorktreeList(
  workspaceId: string,
  list: CoreWorktreeListRead,
  ownerOrganizationId: string | undefined,
  scope: CanopyWorkspaceScope | undefined,
  pageSize: number,
): CoreWorkspaceListSelection<CoreWorktree> {
  const organizationId = scope?.organizationId;
  const worktreeId = scope?.worktreeId;
  const rows = list.rows.filter(
    (row) =>
      (worktreeId === undefined || row.uuid === worktreeId) &&
      (organizationId === undefined || ownerOrganizationId === organizationId),
  );
  const filters: CoreWorkspaceFilters = [
    worktreeId !== undefined && 'worktree-scope',
    organizationId !== undefined && 'organization',
    ...listFilters(list.authority, list.recentlyRemoved),
  ];
  const collection: W5Resource = { kind: 'worktrees', workspaceId };
  return {
    total: rows.length,
    filters: [...filters, isPartialPage(rows.length, pageSize) && 'page'],
    resources: [
      { resource: collection, filters },
      ...rows.map((row) => worktreeResource(workspaceId, row.uuid)),
    ],
    project: () => ({
      collection,
      rows: rows.map((row) => ({
        item: projectCoreWorktree(workspaceId, row),
        resource: worktreeResource(workspaceId, row.uuid).resource,
      })),
    }),
  };
}

export function selectCoreWorktreeListAcrossWorkspaces(
  sidebar: CoreWorkspaceSidebarRead,
  scope: CanopyWorkspaceScope | undefined,
  pageSize: number,
): CoreWorkspaceListSelection<CoreWorktree> {
  const organizationId = scope?.organizationId;
  const worktreeId = scope?.worktreeId;
  const included = sidebar.workspaces.filter((workspace) =>
    isListedForWorktrees(workspace, organizationId),
  );
  const rows = included.flatMap((workspace) =>
    (workspace.worktrees?.rows ?? [])
      .filter((row) => worktreeId === undefined || row.uuid === worktreeId)
      .map((row) => ({ workspaceId: workspace.index.id, row })),
  );
  const collections = included.map(
    (workspace): CoreWorkspaceResourceProjection => ({
      resource: { kind: 'worktrees', workspaceId: workspace.index.id },
      filters: [
        worktreeId !== undefined && 'worktree-scope',
        ...listFilters(
          workspace.worktrees?.authority,
          workspace.worktrees?.recentlyRemoved ?? false,
        ),
      ],
    }),
  );
  return {
    total: rows.length,
    filters: [
      organizationId !== undefined && 'organization',
      ...sidebarFilters(sidebar),
      ...collections.flatMap((collection) => collection.filters ?? []),
      isPartialPage(rows.length, pageSize) && 'page',
    ],
    resources: [
      ...collections,
      ...rows.map((entry) =>
        worktreeResource(entry.workspaceId, entry.row.uuid),
      ),
    ],
    project: () => ({
      rows: rows.map((entry) => ({
        item: projectCoreWorktree(entry.workspaceId, entry.row),
        resource: worktreeResource(entry.workspaceId, entry.row.uuid).resource,
      })),
    }),
  };
}

export async function projectCoreWorktreeList(
  reads: CoreWorkspaceProjectionReads,
  scope: CanopyWorkspaceScope | undefined,
  pageSize: number,
): Promise<CoreWorkspaceProjected<CoreWorkspaceProjectedList<CoreWorktree>>> {
  const workspaceId = scope?.workspaceId;
  if (!workspaceId)
    return projectSelection(
      selectCoreWorktreeListAcrossWorkspaces(
        await reads.readSidebar(),
        scope,
        pageSize,
      ),
    );
  await checkWorktreeWorkspace(reads, workspaceId);
  const list = await reads.readWorktrees(workspaceId);
  const owner = scope.organizationId
    ? (await reads.readManifest(workspaceId)).organizationId
    : undefined;
  return projectSelection(
    selectCoreWorkspaceWorktreeList(workspaceId, list, owner, scope, pageSize),
  );
}

export function findCoreWorktreeAcrossWorkspaces<Row extends CoreWorktreeRow>(
  sidebar: CoreWorkspaceSidebarRead<Row>,
  worktreeId: string,
  organizationId: string | undefined,
): { workspaceId: string; row: Row } | undefined {
  let match: { workspaceId: string; row: Row } | undefined;
  for (const workspace of sidebar.workspaces) {
    if (!isListedForWorktrees(workspace, organizationId)) continue;
    const row = workspace.worktrees?.rows.find(
      (entry) => entry.uuid === worktreeId,
    );
    if (!row) continue;
    if (match) throw ambiguousWorktree();
    match = { workspaceId: workspace.index.id, row };
  }
  return match;
}

export function selectCoreWorktreeGet(
  workspaceId: string,
  row: CoreWorktreeRow,
): CoreWorkspaceSelection<CoreWorkspaceProjectedRow<CoreWorktree>> {
  const projection = worktreeResource(workspaceId, row.uuid);
  return {
    filters: [],
    resources: [projection],
    project: () => ({
      resource: projection.resource,
      item: projectCoreWorktree(workspaceId, row),
    }),
  };
}

export async function projectCoreWorktreeGet(
  reads: CoreWorkspaceProjectionReads,
  worktreeId: string,
  scope: CanopyWorkspaceScope | undefined,
): Promise<CoreWorkspaceProjected<CoreWorkspaceProjectedRow<CoreWorktree>>> {
  const workspaceId = scope?.workspaceId;
  const organizationId = scope?.organizationId;
  let match: { workspaceId: string; row: CoreWorktreeRow } | undefined;
  if (workspaceId) {
    await checkWorktreeWorkspace(reads, workspaceId);
    if (
      organizationId !== undefined &&
      (await reads.readManifest(workspaceId)).organizationId !== organizationId
    )
      throw worktreeNotFound();
    const row = (await reads.readWorktrees(workspaceId)).rows.find(
      (entry) => entry.uuid === worktreeId,
    );
    if (row) match = { workspaceId, row };
  } else {
    match = findCoreWorktreeAcrossWorkspaces(
      await reads.readSidebar(),
      worktreeId,
      organizationId,
    );
  }
  if (!match) throw worktreeNotFound();
  return projectSelection(selectCoreWorktreeGet(match.workspaceId, match.row));
}
