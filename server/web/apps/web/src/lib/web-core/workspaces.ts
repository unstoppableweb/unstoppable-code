// ---------------------------------------------------------------------------
// Web core workspace and worktree reads (CAN-4158).
//
// `core.workspace.*` and `core.worktree.*` reads over the cloud project and
// worktree services, with the visibility the cloud REST routes already apply.
// A cloud worktree is a repository worktree keyed by its stable
// `CloudWorktree.externalId`; Cowork projects list none (their task rows are
// chats, CAN-4156), and no chat takes part in a worktree's identity.
//
// The listings also carry what the cloud sidebar reads from `GET
// /api/cloud/workspaces` (CAN-6111), from the same reader; the nested cloud
// records pass through unchanged, for the browser's own row readers.
//
// Listings are paged by an opaque cursor that pins the listing it came from
// by a fingerprint of its ids: a resume after the listing changed is refused
// rather than silently skipping or repeating rows.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE } from '@canopy/protocol';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  CORE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
  CoreCloudRecordSchema,
  CoreWorkspaceCloudSettingsSchema,
  type CanopyJsonValue,
  type CanopyStreamCursor,
  type CoreWorkspace,
  type CoreWorkspaceGetParamsSchema,
  type CoreWorkspaceListParamsSchema,
  type CoreWorktree,
  type CoreWorktreeGetParamsSchema,
  type CoreWorktreeGetResult,
  type CoreWorktreeListParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import type {
  CloudWorkspaceSandboxRoutes,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import type { CloudWorkspaceListing } from '@/lib/cloud/read-responses/workspaces';
import type {
  CloudWorktreeCreationRead,
  CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import { HEX_COLOR_PATTERN } from '@/lib/cloud/workspace-settings-input';
import { ACCOUNT_EVENTS_CURSOR_EPOCH } from '@/lib/web-core/account-event-cursor';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  type WebCoreError,
} from '@/lib/web-core/operations';

const DEFAULT_PAGE_SIZE = 100;

/** The cloud reads these handlers use; injectable for tests. */
export interface WebCoreWorkspaceReads {
  /** `GET /api/cloud/workspaces`'s listing: projects with the sidebar's fields. */
  readonly readListing: (
    user: CurrentAccountUser,
  ) => Promise<CloudWorkspaceListing>;
  /** One project as that listing has it, or null when it has none. */
  readonly readWorkspace: (
    user: CurrentAccountUser,
    workspaceId: string,
  ) => Promise<CloudWorkspaceSummary | null>;
  /** The caller's visible projects, in sidebar order. */
  readonly listWorkspaces: (
    userId: number,
  ) => Promise<readonly CloudWorkspaceSummary[]>;
  /**
   * The caller's worktree, with its first chat's creation when the reader
   * has it; throws `CloudNotFoundError` when not theirs.
   */
  readonly getWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<
    CloudWorktreeSummaryDto & {
      readonly creation?: CloudWorktreeCreationRead['creation'];
    }
  >;
}

const DEFAULT_READS: WebCoreWorkspaceReads = {
  // Loaded lazily: the cloud services bring the persistence layer.
  readListing: async (user) =>
    (
      await import('@/lib/cloud/read-responses/workspaces')
    ).readCloudWorkspaceListing(user),
  readWorkspace: async (user, workspaceId) =>
    (
      await import('@/lib/cloud/read-responses/workspaces')
    ).readCloudWorkspaceListed(user, workspaceId),
  listWorkspaces: async (userId) =>
    (await import('@/lib/cloud/cloud-service')).listWorkspaces(userId),
  // `GET /api/cloud/worktrees/[id]`'s service call (CAN-6110): its setup
  // reconcile reads Core, logging a failure and answering stored state.
  getWorktree: async (userId, worktreeId) => {
    const { worktree, creation } = await (
      await import('@/lib/cloud/cloud-worktrees')
    ).getCloudWorktreeCreation(userId, worktreeId);
    return { ...worktree, creation };
  },
};

type ListParams = z.output<typeof CoreWorkspaceListParamsSchema>;
type ListResult<Item> = { items: Item[]; nextCursor: string | null };
/** A listing these handlers page; its namespace names a changed listing. */
const LISTING_NAMESPACE = {
  'core.workspace.list': 'core.workspace',
  'core.worktree.list': 'core.worktree',
  'core.chat.task.list': 'core.chat',
} as const;

/** A cloud record as the REST listing serializes it. */
export const record = (value: object): Record<string, CanopyJsonValue> =>
  CoreCloudRecordSchema.parse(JSON.parse(JSON.stringify(value)));

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

function projectWorkspace(workspace: CloudWorkspaceSummary): CoreWorkspace {
  const repository = workspace.repository;
  return {
    workspaceId: workspace.externalId,
    name: workspace.name,
    kind: workspace.executionKind === 'REPOSITORY' ? 'git' : 'cowork',
    ownerOrganizationId: workspace.ownerOrganizationId ?? null,
    ...(workspace.revision === undefined
      ? {}
      : { revision: workspace.revision }),
    createdAt: new Date(workspace.createdAtMs).toISOString(),
    // shortcut: only the root has a remote URL in the summary; multi-repo
    // children list none until their summary carries one.
    repositorySources: repository
      ? [
          {
            repoId: WORKSPACE_ROOT_REPO_ID,
            remoteUrl: `https://github.com/${repository.fullName}`,
          },
        ]
      : [],
    settings: {},
    // Only a color the update accepts, so a read echoes back as an edit.
    ...(workspace.color !== null && HEX_COLOR_PATTERN.test(workspace.color)
      ? { color: workspace.color }
      : {}),
    // The sidebar's fields, as the REST listing has them (CAN-6111).
    description: workspace.description,
    ...(workspace.defaultModelDefinitionId === undefined
      ? {}
      : { defaultModelDefinitionId: workspace.defaultModelDefinitionId }),
    deletionRetentionDays: workspace.deletionRetentionDays,
    ...(workspace.chatsHome ? { chatsHome: true } : {}),
    retainedChatCount: workspace.retainedChatCount,
    coreSandboxId: workspace.coreSandboxId,
    ...(repository === undefined
      ? {}
      : { repository: repository === null ? null : record(repository) }),
    ...(workspace.itemGroups === undefined
      ? {}
      : { itemGroups: workspace.itemGroups.map(record) }),
    ...(workspace.itemGroupsRevision === undefined
      ? {}
      : { itemGroupsRevision: workspace.itemGroupsRevision }),
    ...(workspace.itemGroupingAvailable === undefined
      ? {}
      : { itemGroupingAvailable: workspace.itemGroupingAvailable }),
    ...(workspace.modelLibrary === undefined
      ? {}
      : { modelLibrary: workspace.modelLibrary }),
    chats: workspace.chats.map(record),
  };
}

/**
 * The catalog's lifecycle for a cloud worktree. Archiving is reported as
 * archived: the worktree is fenced from that point, and restore applies.
 */
function worktreeState(
  worktree: CloudWorktreeSummaryDto,
): CoreWorktree['state'] {
  if (worktree.lifecycle === 'deleted' || worktree.lifecycle === 'purged')
    return 'deleting';
  if (
    worktree.lifecycle === 'archived' ||
    worktree.state === 'ARCHIVING' ||
    worktree.state === 'ARCHIVED'
  )
    return 'archived';
  if (worktree.state === 'FAILED' || worktree.recovery?.needed) return 'error';
  return worktree.state === 'CREATING' ? 'creating' : 'ready';
}

export function projectWorktree(
  worktree: CloudWorktreeSummaryDto,
): CoreWorktree {
  // The root repository names the worktree's branch, as desktop's does.
  const root = worktree.repositories[0];
  if (root === undefined)
    throw new Error(`Cloud worktree ${worktree.externalId} has no repository.`);
  return {
    worktreeId: worktree.externalId,
    workspaceId: worktree.workspaceId,
    name: worktree.label || root.branchName,
    state: worktreeState(worktree),
    revision: worktree.revision,
    baseBranch: root.baseBranch,
    branch: root.branchName,
    createdAt: new Date(worktree.createdAtMs).toISOString(),
  };
}

/**
 * The listed worktree: the catalog's fields and what the cloud sidebar reads
 * (CAN-6111). Command results stay the catalog's: their schema bounds values
 * at a plain JSON value's 32 KiB, which a long setup log exceeds.
 */
function projectListedWorktree(
  worktree: CloudWorktreeSummaryDto,
): CoreWorktree {
  return {
    ...projectWorktree(worktree),
    label: worktree.label,
    hidden: worktree.hidden,
    cloudState: worktree.state,
    stateError:
      worktree.stateError === null ? null : record(worktree.stateError),
    lifecycle: worktree.lifecycle,
    lifecycleRevision: worktree.lifecycleRevision,
    lastActivityAt: iso(worktree.lastActivityAtMs),
    archivedAt: iso(worktree.archivedAtMs),
    expiresAt: iso(worktree.expiresAtMs),
    coreSandboxId: worktree.coreSandboxId,
    sandboxRevision: worktree.sandboxRevision,
    repositories: worktree.repositories.map(record),
    archive: worktree.archive === null ? null : record(worktree.archive),
    recovery: worktree.recovery === null ? null : record(worktree.recovery),
    ...(worktree.setup === undefined
      ? {}
      : { setup: worktree.setup === null ? null : record(worktree.setup) }),
    ...(worktree.firstMessage === undefined
      ? {}
      : {
          firstMessage:
            worktree.firstMessage === null
              ? null
              : record(worktree.firstMessage),
        }),
    ...(worktree.activeCombine === undefined
      ? {}
      : {
          activeCombine:
            worktree.activeCombine === null
              ? null
              : record(worktree.activeCombine),
        }),
  };
}

/** The page of `items` that `params` asks for; throws the cursor's refusal. */
export function page<Item>(
  operation: keyof typeof LISTING_NAMESPACE,
  params: {
    readonly scope?: Readonly<Record<string, unknown>>;
    readonly pageSize?: number;
    readonly cursor?: string;
  },
  items: readonly Item[],
  idOf: (item: Item) => string,
): ListResult<Item> {
  const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
  const scope = Object.entries(params.scope ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const listing = digest([operation, scope, pageSize]);
  const fingerprint = digest(items.map(idOf));
  let offset = 0;
  if (params.cursor !== undefined) {
    const cursor = readCursor(params.cursor);
    if (cursor === null)
      throw refuse('invalid_argument', 'This list cursor is not valid.');
    if (cursor.listing !== listing)
      throw refuse(
        'invalid_argument',
        'This list cursor belongs to a different listing. Repeat the scope and page size it was issued for.',
      );
    if (cursor.fingerprint !== fingerprint) {
      const namespace = LISTING_NAMESPACE[operation];
      throw refuse(
        'failed_precondition',
        'The listing changed. Restart it without a cursor.',
        {
          code: `${namespace}.invalidState`,
          retry: { kind: 'after_refresh', resource: namespace },
        },
      );
    }
    // Checked after the fingerprint: a listing that shrank is a change.
    if (cursor.offset > items.length)
      throw refuse('invalid_argument', 'This list cursor is not valid.');
    offset = cursor.offset;
  }
  const end = offset + pageSize;
  return {
    items: items.slice(offset, end),
    nextCursor:
      end < items.length
        ? Buffer.from(
            JSON.stringify({ v: 1, listing, fingerprint, offset: end }),
          ).toString('base64url')
        : null,
  };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

function readCursor(
  cursor: string,
): { listing: string; fingerprint: string; offset: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v: unknown = Reflect.get(value, 'v');
  const listing: unknown = Reflect.get(value, 'listing');
  const fingerprint: unknown = Reflect.get(value, 'fingerprint');
  const offset: unknown = Reflect.get(value, 'offset');
  return v === 1 &&
    typeof listing === 'string' &&
    typeof fingerprint === 'string' &&
    typeof offset === 'number' &&
    Number.isSafeInteger(offset) &&
    offset > 0
    ? { listing, fingerprint, offset }
    : null;
}

function inOrganization(
  workspace: CloudWorkspaceSummary,
  organizationId: string | undefined,
): boolean {
  return (
    organizationId === undefined ||
    (workspace.ownerOrganizationId ?? null) === organizationId
  );
}

/** A listing read, with its owner refusal as the web core's. */
async function ownerRefused<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    // Loaded lazily, as the reader is.
    const { CloudOwnerOrganizationNotFoundError } =
      await import('@/lib/cloud/cloud-service');
    // REST's code, so the page keeps this sentence (CAN-6924).
    if (error instanceof CloudOwnerOrganizationNotFoundError)
      throw refuse('permission_denied', AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE, {
        details: { cloudCode: 'work_owner_not_member' },
      });
    throw error;
  }
}

export async function listWebCoreWorkspaces(
  session: WebCoreSession,
  params: ListParams,
  reads: WebCoreWorkspaceReads = DEFAULT_READS,
): Promise<
  ListResult<CoreWorkspace> & {
    realtimeCursor?: CanopyStreamCursor;
    cloudChatSharingEnabled: boolean;
  }
> {
  const unserved = unservedScope(session, params.scope, [
    'organizationId',
    'workspaceId',
  ]);
  if (unserved) throw unserved;
  const { workspaceId, organizationId } = params.scope ?? {};
  const listing = await ownerRefused(reads.readListing(session.user));
  const workspaces = listing.workspaces.filter(
    (workspace) =>
      (workspaceId === undefined || workspace.externalId === workspaceId) &&
      inOrganization(workspace, organizationId),
  );
  return {
    ...page(
      'core.workspace.list',
      params,
      workspaces.map(projectWorkspace),
      (workspace) => workspace.workspaceId,
    ),
    cloudChatSharingEnabled: listing.cloudChatSharingEnabled,
    // `core.events.subscribe` for the account families resumes here.
    ...(listing.realtimeCursor === undefined
      ? {}
      : {
          realtimeCursor: {
            daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH,
            sequence: listing.realtimeCursor,
          },
        }),
  };
}

export async function getWebCoreWorkspace(
  session: WebCoreSession,
  params: z.output<typeof CoreWorkspaceGetParamsSchema>,
  reads: WebCoreWorkspaceReads = DEFAULT_READS,
): Promise<CoreWorkspace> {
  const unserved = unservedScope(session, params.scope, ['organizationId']);
  if (unserved) throw unserved;
  const workspace = await ownerRefused(
    reads.readWorkspace(session.user, params.workspaceId),
  );
  if (!workspace || !inOrganization(workspace, params.scope?.organizationId))
    throw refuse('not_found', 'Workspace not found.', {
      code: 'core.workspace.notFound',
    });
  const project = projectWorkspace(workspace);
  if (params.revision === undefined) return project;
  // Revision 2 (CAN-6093): the settings GET's own read, only when asked, so
  // a plain get stays the listing row.
  const { readCloudWorkspaceSettings } =
    await import('@/lib/cloud/read-responses/workspace-settings');
  let settings: Awaited<ReturnType<typeof readCloudWorkspaceSettings>>;
  try {
    settings = await readCloudWorkspaceSettings(
      session.request,
      session.user,
      params.workspaceId,
    );
  } catch (error) {
    if (error instanceof CloudNotFoundError)
      throw refuse('not_found', 'Workspace not found.', {
        code: 'core.workspace.notFound',
      });
    throw error;
  }
  const { workspace: stored, ...unavailable } = settings;
  return {
    ...project,
    // As the route serializes it.
    cloudSettings: CoreWorkspaceCloudSettingsSchema.parse(
      JSON.parse(JSON.stringify({ ...stored, ...unavailable })),
    ),
  };
}

export async function listWebCoreWorktrees(
  session: WebCoreSession,
  params: z.output<typeof CoreWorktreeListParamsSchema>,
  reads: WebCoreWorkspaceReads = DEFAULT_READS,
): Promise<ListResult<CoreWorktree>> {
  const unserved = unservedScope(session, params.scope, [
    'organizationId',
    'workspaceId',
    'worktreeId',
  ]);
  if (unserved) throw unserved;
  const { workspaceId, organizationId, worktreeId } = params.scope ?? {};
  const workspaces = (await reads.listWorkspaces(session.user.id)).filter(
    (workspace) =>
      (workspaceId === undefined || workspace.externalId === workspaceId) &&
      inOrganization(workspace, organizationId),
  );
  if (workspaceId !== undefined && workspaces.length === 0)
    throw refuse('not_found', 'Workspace not found.', {
      code: 'core.worktree.notFound',
    });
  const worktrees = workspaces.flatMap((workspace) =>
    (workspace.worktrees ?? []).filter(
      (worktree) =>
        worktreeId === undefined || worktree.externalId === worktreeId,
    ),
  );
  return page(
    'core.worktree.list',
    params,
    worktrees.map(projectListedWorktree),
    (worktree) => worktree.worktreeId,
  );
}

export async function getWebCoreWorktree(
  session: WebCoreSession,
  params: z.output<typeof CoreWorktreeGetParamsSchema>,
  reads: WebCoreWorkspaceReads = DEFAULT_READS,
): Promise<CoreWorktreeGetResult> {
  const unserved = unservedScope(session, params.scope, ['workspaceId']);
  if (unserved) throw unserved;
  let worktree: Awaited<ReturnType<WebCoreWorkspaceReads['getWorktree']>>;
  try {
    worktree = await reads.getWorktree(session.user.id, params.worktreeId);
  } catch (error) {
    if (!(error instanceof CloudNotFoundError)) throw error;
    throw worktreeNotFound();
  }
  if (
    params.scope?.workspaceId !== undefined &&
    params.scope.workspaceId !== worktree.workspaceId
  )
    throw worktreeNotFound();
  const { creation } = worktree;
  return {
    ...projectListedWorktree(worktree),
    ...(creation?.blockedBy && { creationBlockedBy: creation.blockedBy }),
    ...(creation && {
      creation: {
        pending: creation.pending,
        chat: creation.chat && record(creation.chat),
      },
    }),
  };
}

/** One sandbox's Host tab state, with its deadline as ISO. */
function projectSandbox({
  expiresAtMs,
  declaredPorts,
  routes,
  ...rest
}: Omit<CloudWorkspaceSandboxRoutes, 'hostModeEnabled' | 'worktrees'>) {
  return {
    ...rest,
    declaredPorts: [...declaredPorts],
    routes: [...routes],
    expiresAt: iso(expiresAtMs),
  };
}

/**
 * `GET /api/cloud/workspaces/[workspaceId]/sandbox-routes`'s read, from its
 * own service: a sandbox Core cannot be asked about degrades to an empty
 * state with a warning, never an error.
 */
export async function getWebCoreSandboxRoutes(
  session: WebCoreSession,
  workspaceId: string,
) {
  const { getWorkspaceSandboxRoutes } =
    await import('@/lib/cloud/cloud-service');
  let sandbox: CloudWorkspaceSandboxRoutes;
  try {
    sandbox = await getWorkspaceSandboxRoutes(session.user.id, workspaceId);
  } catch (error) {
    if (error instanceof CloudNotFoundError)
      throw refuse('not_found', 'Workspace not found.', {
        code: 'core.workspace.notFound',
      });
    throw error;
  }
  const { hostModeEnabled, worktrees, ...project } = sandbox;
  return {
    hostModeEnabled,
    ...projectSandbox(project),
    ...(worktrees === undefined
      ? {}
      : {
          worktrees: worktrees.map(({ worktreeId, label, state, ...rest }) => ({
            worktreeId,
            label,
            state,
            ...projectSandbox(rest),
          })),
        }),
  };
}

function worktreeNotFound(): WebCoreError {
  return refuse('not_found', 'Worktree not found.', {
    code: 'core.worktree.notFound',
  });
}

export const WEB_CORE_WORKSPACE_OPERATIONS = {
  'core.workspace.list': defineWebCoreOperation(
    'core.workspace.list',
    CORE_QUERY_DEFINITIONS['core.workspace.list'],
    ({ session, params }) => listWebCoreWorkspaces(session, params),
  ),
  'core.workspace.get': defineWebCoreOperation(
    'core.workspace.get',
    CORE_QUERY_DEFINITIONS['core.workspace.get'],
    ({ session, params }) => getWebCoreWorkspace(session, params),
  ),
  'core.worktree.list': defineWebCoreOperation(
    'core.worktree.list',
    CORE_QUERY_DEFINITIONS['core.worktree.list'],
    ({ session, params }) => listWebCoreWorktrees(session, params),
  ),
  'core.worktree.get': defineWebCoreOperation(
    'core.worktree.get',
    CORE_QUERY_DEFINITIONS['core.worktree.get'],
    ({ session, params }) => getWebCoreWorktree(session, params),
  ),
  // No `available` gate: like the reads above, it opens nothing beyond what
  // the connection route's cloud surface gate already covers.
  'core.workspace.sandboxRoutes.get': defineWebCoreOperation(
    'core.workspace.sandboxRoutes.get',
    CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS[
      'core.workspace.sandboxRoutes.get'
    ],
    ({ session, params }) =>
      getWebCoreSandboxRoutes(session, params.workspaceId),
  ),
};
