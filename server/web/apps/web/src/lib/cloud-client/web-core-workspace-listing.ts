import { ACCOUNT_EVENTS_CURSOR_EPOCH } from '@/lib/web-core/account-event-cursor';
import {
  webCoreOnlineOrEnded,
  webCoreRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from '@/components/chat/cloud-request-error';
import { webCoreRequest } from '@/components/chat/web-core-requests';

type Row = Readonly<Record<string, unknown>>;

const LISTING_TIMEOUT_MS = 10_000;

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const rows = (value: unknown): readonly Row[] =>
  Array.isArray(value) ? value.filter(isRow) : [];

const ms = (value: unknown): number | null =>
  typeof value === 'string' ? Date.parse(value) : null;

function present(row: Row, key: string, as = key): Record<string, unknown> {
  return Object.hasOwn(row, key) ? { [as]: row[key] } : {};
}

function worktreeRow(worktree: Row): Record<string, unknown> {
  return {
    ...present(worktree, 'setup'),
    ...present(worktree, 'firstMessage'),
    ...present(worktree, 'activeCombine'),
    externalId: worktree.worktreeId,
    workspaceId: worktree.workspaceId,
    label: worktree.label,
    hidden: worktree.hidden,
    state: worktree.cloudState,
    stateError: worktree.stateError,
    lifecycle: worktree.lifecycle,
    lifecycleRevision: worktree.lifecycleRevision,
    revision: worktree.revision,
    createdAtMs: ms(worktree.createdAt),
    lastActivityAtMs: ms(worktree.lastActivityAt),
    archivedAtMs: ms(worktree.archivedAt),
    expiresAtMs: ms(worktree.expiresAt),
    coreSandboxId: worktree.coreSandboxId,
    sandboxRevision: worktree.sandboxRevision,
    repositories: worktree.repositories,
    archive: worktree.archive,
    recovery: worktree.recovery,
  };
}

function workspaceRow(
  workspace: Row,
  worktrees: readonly Row[],
): Record<string, unknown> {
  const repository = workspace.kind === 'git';
  const own = worktrees.filter(
    (worktree) => worktree.workspaceId === workspace.workspaceId,
  );
  return {
    ...present(workspace, 'defaultModelDefinitionId'),
    ...present(workspace, 'modelLibrary'),
    ...present(workspace, 'chatsHome'),
    ...present(workspace, 'itemGroups'),
    ...present(workspace, 'itemGroupsRevision'),
    ...present(workspace, 'itemGroupingAvailable'),
    retainedChatCount: workspace.retainedChatCount,
    deletionRetentionDays: workspace.deletionRetentionDays,
    ...present(workspace, 'revision'),
    externalId: workspace.workspaceId,
    name: workspace.name,
    description: workspace.description,
    color: workspace.color ?? null,
    coreSandboxId: workspace.coreSandboxId,
    createdAtMs: ms(workspace.createdAt),
    ...present(workspace, 'ownerOrganizationId'),
    executionKind: repository ? 'REPOSITORY' : 'COWORK',
    ...present(workspace, 'repository'),
    ...(repository ? { worktrees: own.map(worktreeRow) } : {}),
    chats: rows(workspace.chats),
  };
}

export function listingFromWebCore(
  projects: unknown,
  worktrees: unknown,
  realtimeStream: boolean,
): Record<string, unknown> {
  const listing = isRow(projects) ? projects : {};
  const cursor = isRow(listing.realtimeCursor) ? listing.realtimeCursor : null;
  const items = rows(worktrees);
  return {
    workspaces: rows(listing.items).map((workspace) =>
      workspaceRow(workspace, items),
    ),
    cloudChatSharingEnabled: listing.cloudChatSharingEnabled === true,
    realtimeStream,
    ...(cursor?.daemonEpoch === ACCOUNT_EVENTS_CURSOR_EPOCH &&
    typeof cursor.sequence === 'number'
      ? { realtimeCursor: cursor.sequence }
      : {}),
  };
}

async function allPages(
  connection: WebCoreConnection,
  method: 'core.workspace.list' | 'core.worktree.list',
  signal: AbortSignal,
): Promise<Row> {
  const items: unknown[] = [];
  let first: Row | null = null;
  let cursor: string | null = null;
  do {
    const page: unknown = await webCoreRequest(
      connection,
      method,
      { pageSize: 500, ...(cursor === null ? {} : { cursor }) },
      undefined,
      signal,
    );
    if (!isRow(page)) throw new Error(`${method} answered no listing.`);
    first ??= page;
    if (Array.isArray(page.items)) items.push(...page.items);
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
  return { ...first, items };
}

export async function readWorkspaceListingOverWebCore(
  connection: WebCoreConnection,
): Promise<Record<string, unknown> | null> {
  await webCoreOnlineOrEnded(connection);
  if (webCoreRefused(connection.getSnapshot())) return null;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), LISTING_TIMEOUT_MS);
  try {
    const projects = await allPages(
      connection,
      'core.workspace.list',
      deadline.signal,
    );
    const worktrees = await allPages(
      connection,
      'core.worktree.list',
      deadline.signal,
    );
    return listingFromWebCore(
      projects,
      worktrees.items,
      connection.serves?.('core.events.subscribe') ?? false,
    );
  } catch (error) {
    if (deadline.signal.aborted)
      throw new CloudRequestError(504, null, null, 'The request timed out.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
