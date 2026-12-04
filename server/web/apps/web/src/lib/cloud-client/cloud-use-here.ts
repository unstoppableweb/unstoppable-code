import type { RecommendedConnectorsClient } from '@canopy/app-core/client';
import { resolveAccountMcpRef } from '@canopy/protocol/mcp-servers';
import type {
  McpNeedsYouAccount,
  McpNeedsYouUseHereResult,
  ProjectSelection,
} from '@canopy/ui-app/capability';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { fetchCloudWorkspaceDefaults } from '@/lib/cloud-client/cloud-workspace-defaults';

/** How many workspace reads or writes run at once. */
const CONCURRENCY = 4;
/** Accounts per connector the guarded add takes as the ones it replaces. */
const REPLACED_ACCOUNTS_LIMIT = 64;
/** How long one workspace read may take, body included, before it's unknown. */
const READ_DEADLINE_MS = 15_000;

/** `read`, or a rejection once `ms` pass first. */
function withinDeadline<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('The read took too long.')),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface OrganizationWorkspace {
  readonly id: string;
  readonly organizationId: string;
  /** The stored MCP refs; unknown when the defaults couldn't be read. */
  readonly refs:
    | readonly {
        readonly serverId: string;
        readonly configId: string;
        readonly owner?: unknown;
      }[]
    | 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The member's cloud workspaces an organization owns, from the list route. */
async function readOrganizationWorkspaceList(): Promise<
  readonly { readonly id: string; readonly organizationId: string }[]
> {
  const response = await fetchBackendUrl('/cloud/workspaces', {
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Could not read your projects.');
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.workspaces))
    throw new Error('Could not read your projects.');
  return body.workspaces.flatMap((workspace: unknown) =>
    isRecord(workspace) &&
    typeof workspace.externalId === 'string' &&
    typeof workspace.ownerOrganizationId === 'string'
      ? [
          {
            id: workspace.externalId,
            organizationId: workspace.ownerOrganizationId.toLowerCase(),
          },
        ]
      : [],
  );
}

async function inBatches<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
  stop: () => boolean = () => false,
): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (
        let item = queue.shift();
        item !== undefined && !stop();
        item = queue.shift()
      )
        await run(item);
    }),
  );
}

function errorPayload(error: unknown): {
  readonly kind: unknown;
  readonly reason: unknown;
} {
  if (!isRecord(error) || !isRecord(error.payload))
    return { kind: undefined, reason: undefined };
  const { kind, details } = error.payload;
  return { kind, reason: isRecord(details) ? details.reason : undefined };
}

/**
 * Whether a cloud workspace's defaults already choose a usable account of
 * the server: the organization's shared connection, or one of the member's
 * accounts that works. A chosen account that doesn't work, or an older
 * account ref this can't resolve, is unknown: the row opens the account.
 */
export function workspaceSelects(
  workspace: OrganizationWorkspace,
  serverKey: string,
  serverAccounts: readonly McpNeedsYouAccount[],
  usableConnectionIds: ReadonlySet<string>,
): ProjectSelection {
  if (workspace.refs === 'unknown') return 'unknown';
  // Cloud chats drop an organization's connector refs (connectors carry no
  // organization owner on the web yet), so only the person's own count.
  const refs = workspace.refs.filter((ref) => ref.owner === undefined);
  const personal = refs.filter(
    (ref) => ref.owner === undefined && ref.serverId === serverKey,
  );
  if (personal.length === 0)
    return refs.some(
      (ref) => ref.owner === undefined && ref.serverId.startsWith('account:'),
    )
      ? 'unknown'
      : false;
  // Resolved as chats resolve them: a curated `default` ref reaches the
  // person's default account of the server.
  return personal.some((ref) => {
    const resolved = resolveAccountMcpRef(serverAccounts, ref);
    return (
      resolved !== undefined && usableConnectionIds.has(resolved.connectionId)
    );
  })
    ? true
    : 'unknown';
}

/**
 * The member's cloud workspaces that an organization owns, each with its
 * stored MCP refs. Unreadable stored defaults may hold their choice: the
 * guarded add leaves them alone, so they read as unknown.
 */
export async function readOrganizationWorkspaces(): Promise<
  readonly OrganizationWorkspace[]
> {
  // Bounded, body included: a read that stalls leaves the rows on Open
  // instead of holding every organization's eligibility.
  const owned = await withinDeadline(
    readOrganizationWorkspaceList(),
    READ_DEADLINE_MS,
  );
  const read: OrganizationWorkspace[] = [];
  await inBatches(owned, async (workspace) => {
    const defaults = await withinDeadline(
      fetchCloudWorkspaceDefaults(workspace.id),
      READ_DEADLINE_MS,
    ).catch(() => null);
    read.push({
      ...workspace,
      refs:
        defaults === null || defaults.defaultPluginSelectionsUnreadable === true
          ? 'unknown'
          : (defaults.defaultPluginSelections?.mcpServerRefs ?? []),
    });
  });
  return read;
}

/**
 * Use here on web (CAN-8460): the guarded account add in each destination
 * workspace, a few at a time, counted for the shared summary. A sign-out,
 * an account that isn't theirs, or one that needs attention stops the run;
 * any other refusal counts that workspace as failed and the run goes on.
 */
export async function runCloudUseHere(
  port: RecommendedConnectorsClient,
  request: {
    readonly destinations: readonly OrganizationWorkspace[];
    readonly serverKey: string;
    readonly account: Pick<McpNeedsYouAccount, 'configId' | 'connectionId'>;
    readonly otherAccounts: readonly Pick<
      McpNeedsYouAccount,
      'serverKey' | 'configId'
    >[];
    /** Whether the asking action is still the latest; checked per write. */
    readonly isCurrent?: () => boolean;
  },
): Promise<McpNeedsYouUseHereResult> {
  const { destinations, serverKey, account } = request;
  let added = 0;
  let skipped = 0;
  let failed = 0;
  let excluded = 0;
  let unresolved = 0;
  let stopped = false;
  let signedOut = false;
  let accountRemoved = false;
  let notServedYet = false;
  let accountNeedsAttention = false;
  // The recommendation as it stands now: an organization whose
  // recommendation was withdrawn or set aside since the row was read is
  // left out.
  let stillRecommended: ReadonlySet<string>;
  let freshState: string | undefined;
  let listedAll = true;
  try {
    const read = await port.list();
    const item = read.items.find(
      (candidate) => candidate.serverKey === serverKey,
    );
    freshState = item?.accounts.find(
      (theirs) => theirs.connectionId === account.connectionId,
    )?.state;
    listedAll = (item?.accounts.length ?? 0) < REPLACED_ACCOUNTS_LIMIT;
    stillRecommended = new Set(
      (item?.scopes ?? []).flatMap((scope) =>
        scope.kind === 'organization' && !scope.dismissed
          ? [scope.organizationId.toLowerCase()]
          : [],
      ),
    );
  } catch (error) {
    const { kind } = errorPayload(error);
    return {
      added,
      skipped,
      failed: kind === 'unauthenticated' ? 0 : destinations.length,
      excluded,
      unresolved,
      stopped: kind === 'unauthenticated',
      accountNeedsAttention,
      signedOut: kind === 'unauthenticated',
      accountRemoved,
    };
  }
  // The account as the server sees it now, brand checks included: one it
  // calls unavailable, turned off or expired since needs the member first.
  if (freshState === undefined && listedAll && stillRecommended.size > 0)
    return {
      added,
      skipped,
      failed,
      excluded,
      unresolved,
      stopped: true,
      accountNeedsAttention,
      signedOut,
      accountRemoved: true,
    };
  if (freshState !== undefined && freshState !== 'connected')
    return {
      added,
      skipped,
      failed,
      excluded,
      unresolved,
      stopped: true,
      accountNeedsAttention: true,
      signedOut,
      accountRemoved,
    };
  const current = destinations.filter((workspace) =>
    stillRecommended.has(workspace.organizationId),
  );
  excluded += destinations.length - current.length;
  const replaceConfigIds = request.otherAccounts
    .flatMap((other) =>
      other.serverKey === serverKey && other.configId !== account.configId
        ? [other.configId]
        : [],
    )
    .slice(0, REPLACED_ACCOUNTS_LIMIT);
  await inBatches(
    current,
    async (workspace) => {
      try {
        // A newer action superseded this run: write no more.
        if (request.isCurrent?.() === false) {
          stopped = true;
          return;
        }
        const reply = await port.useHere?.({
          projectId: workspace.id,
          ref: { serverId: serverKey, configId: account.configId },
          replaceConfigIds,
          expectedOwner: { organizationId: workspace.organizationId },
        });
        if (reply === undefined) throw new Error('Use here is unavailable');
        if (reply.outcome === 'added') added += 1;
        else if (reply.outcome === 'excluded') excluded += 1;
        else if (reply.outcome === 'unresolved') unresolved += 1;
        else skipped += 1;
      } catch (error) {
        const { kind, reason } = errorPayload(error);
        if (kind === 'unauthenticated') {
          signedOut = true;
          stopped = true;
        } else if (
          kind === 'failed_precondition' &&
          reason === 'not_your_account'
        ) {
          // The web core refuses an account that isn't theirs any more.
          accountRemoved = true;
          stopped = true;
        } else if (
          kind === 'failed_precondition' &&
          reason === 'account_needs_attention'
        ) {
          // Turned off or signed out since the page read it.
          accountNeedsAttention = true;
          stopped = true;
        } else if (
          kind === 'capability_unavailable' ||
          kind === 'invalid_argument'
        ) {
          // A replica still on the release before the guarded add (a rolling
          // deploy): nothing changed there, and a later try reaches a newer one.
          notServedYet = true;
          stopped = true;
        } else failed += 1;
      }
    },
    () => stopped || request.isCurrent?.() === false,
  );
  return {
    added,
    skipped,
    failed,
    excluded,
    unresolved,
    stopped,
    accountNeedsAttention,
    signedOut,
    accountRemoved,
    ...(notServedYet ? { notServedYet } : {}),
  };
}
