// ---------------------------------------------------------------------------
// The cloud listing over the web core (CAN-6092, CAN-6093).
//
// With `canopy-web-core-client` on, /chat reads its projects, chats and
// worktrees through `core.workspace.list` and `core.worktree.list` instead of
// `GET /api/cloud/workspaces`. Both listings come from the route's own reader
// (CAN-6111), so this only puts each field back under the route's name; the
// result goes through the same readers the route's body does
// (`withReadableWorktrees`, `readCloudWorkspaceRowExecution`). Like the
// other cloud-client stores, it is part of the web host's cloud adapter
// layer, so it calls the connection itself (CAN-6092).
// ---------------------------------------------------------------------------

import { ACCOUNT_EVENTS_CURSOR_EPOCH } from '@/lib/web-core/account-event-cursor';
import {
  webCoreOnlineOrEnded,
  webCoreRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from '@/components/chat/cloud-request-error';
import { webCoreRequest } from '@/components/chat/web-core-requests';

type Row = Readonly<Record<string, unknown>>;

/** As the shared chat lists and the Files roots read: stage one awaits it. */
const LISTING_TIMEOUT_MS = 10_000;

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const rows = (value: unknown): readonly Row[] =>
  Array.isArray(value) ? value.filter(isRow) : [];

/** The ISO time as the route's milliseconds; null stays null. */
const ms = (value: unknown): number | null =>
  typeof value === 'string' ? Date.parse(value) : null;

/** `key` copied when the web core sent it, as the route omits it otherwise. */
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
    // Cowork keeps its summary without worktrees, as the route sends it.
    ...(repository ? { worktrees: own.map(worktreeRow) } : {}),
    chats: rows(workspace.chats),
  };
}

/**
 * The route's body from a `core.workspace.list` result (its pages merged),
 * every `core.worktree.list` item, and whether the connection serves
 * `core.events.subscribe` (the route's `realtimeStream`: both read
 * `isRealtimeStreamEnabled`, the stream at the handshake).
 */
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

/** Every page of `method`'s listing: items, and the first page's other fields. */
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

/**
 * `GET /api/cloud/workspaces` over the web core: the route's body, for the
 * same readers. Waits while the connection is connecting or offline, as the
 * page has nothing authoritative to show until it is online, but not once it
 * has ended (closed, or refused for good). Throws `CloudRequestError` as the
 * route's read would, also when a page has not answered within 10 s: the
 * load error, not a first screen that waits forever. Null when the web core
 * refused before ever serving the page: the caller reads the route (CAN-6859).
 */
export async function readWorkspaceListingOverWebCore(
  connection: WebCoreConnection,
): Promise<Record<string, unknown> | null> {
  // Ended otherwise (closed, or access gone), its reads refuse as the load error.
  await webCoreOnlineOrEnded(connection);
  if (webCoreRefused(connection.getSnapshot())) return null;
  // Projects first: a worktree created after their snapshot is then still in
  // the worktree read, so no listed chat loses its worktree, and the stream
  // resumes from the project read's cursor.
  // Timed here, not by the server against this browser's clock, which may be off.
  // A cleared timer, not AbortSignal.timeout: it stops when the read ends.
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
    // shortcut: the stream setting is read at the handshake, so a change takes
    // effect on the next connection, not the next listing read.
    return listingFromWebCore(
      projects,
      worktrees.items,
      connection.serves?.('core.events.subscribe') ?? false,
    );
  } catch (error) {
    // The abort reads as `cancelled`; the person cancelled nothing.
    if (deadline.signal.aborted)
      throw new CloudRequestError(504, null, null, 'The request timed out.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
