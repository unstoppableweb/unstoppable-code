import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { resolveCanopyCloudCredentialContext } from '../canopy-cloud/client';
import {
  credentialOwner,
  invalidateAccountMcpConnections,
  listAccountMcpConnections,
  subscribeMcpScopeAccounts,
  type McpScopeAccountsSnapshot,
} from '../canopy-cloud/mcp-connections';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { outsideW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { outsideW5CommitScope } from '../lib/w5-commit-scope';
import { sendToAllWindows } from '../lib/window-send';
import { subscribeWorkspaceConfigWritten } from '../plugins/project-plugin-defaults-cache';
import { fillMcpScopeAccounts } from './server-ref-rewrite';
import type { McpScopeClaim } from '@canopy/protocol/canopy-core';
import { mcpScopeKeyForOwner } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
import type {
  McpScopeClaimProjectsExclusion,
  McpScopeProjectsRead,
  McpScopeProjectsRequest,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  prepareScopeExclusionsInDaemon,
  readScopeProjectsInDaemon,
} from '../lib/daemon-mcp-management-route';
import { listAccountMcpConnectionsOnMain } from './account-mcp-main-route';
import {
  updateWorkspacePlugins,
  WorkspacePluginsRefusedError,
} from '../lib/workspace-plugin-defaults';
import { organizationLayerForWorkspace } from '../organization-capabilities/service';
import { projectMayHoldSharedRun } from './shared-run-chats';

const FRESH_MS = 60_000;
const REWALK_MS = 10 * 60_000;
const HOLD_MS = 5 * 60_000;

interface Read extends McpScopeAccountsSnapshot {
  readonly digest: string;
  readonly readAt: number;
}

let latest: Read | undefined;
let walked: { readonly digest: string; readonly at: number } | undefined;
const failed = new Set<string>();
const written = new Set<string>();
let chain: Promise<void> = Promise.resolve();
let watchingWrites = false;

export interface McpScopeClaimHold {
  readonly accountId: string;
  readonly scopeKey: string;
  readonly serverKey: string;
  readonly claimId: string;
}

const holds = new Map<string, McpScopeClaimHold & { readonly until: number }>();

function holdKey(
  hold: Pick<McpScopeClaimHold, 'scopeKey' | 'serverKey'>,
): string {
  return `${hold.scopeKey}\n${hold.serverKey}`;
}

function holdMcpScopeClaims(hold: McpScopeClaimHold): void {
  holds.set(holdKey(hold), { ...hold, until: Date.now() + HOLD_MS });
}

export function releaseMcpScopeClaimHold(
  hold: Pick<McpScopeClaimHold, 'scopeKey' | 'serverKey' | 'claimId'>,
): void {
  if (holds.get(holdKey(hold))?.claimId !== hold.claimId) return;
  holds.delete(holdKey(hold));
  walked = undefined;
  if (latest !== undefined) void mcpScopeAccountsRead(latest);
}

function admitted(accountId: string, claim: McpScopeClaim): boolean {
  const hold = holds.get(holdKey(claim));
  if (hold === undefined) return true;
  if (hold.until <= Date.now()) {
    holds.delete(holdKey(claim));
    walked = undefined;
    return true;
  }
  return hold.accountId !== accountId || hold.claimId === claim.claimId;
}

function digestOf(snapshot: McpScopeAccountsSnapshot): string {
  const claims = snapshot.claims.map((claim) =>
    [
      claim.scopeKey,
      claim.serverKey,
      claim.claimId,
      claim.connectionId,
      claim.configId,
    ].join(' '),
  );
  return createHash('sha256')
    .update(
      JSON.stringify([
        snapshot.accountId,
        claims.sort(),
        [...snapshot.connectionIds].sort(),
      ]),
    )
    .digest('hex');
}

function enqueue(run: () => Promise<void>): Promise<void> {
  chain = outsideStorageAdmission(() =>
    outsideW5CommitScope(() =>
      outsideW5LockFreeStep(() =>
        chain.then(run).catch((error: unknown) => {
          logMainProcessWarn('[mcp-scope-accounts] fill stopped', { error });
        }),
      ),
    ),
  );
  return chain;
}

function reloadInEveryWindow(workspaceId: string): void {
  sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, { workspaceId });
}

async function fill(
  read: Read,
  projectIds?: readonly string[],
): Promise<readonly string[]> {
  const { failed: failures } = await fillMcpScopeAccounts(
    {
      accountId: read.accountId,
      claims: read.claims,
      admits: (claim) => admitted(read.accountId, claim),
      connectionIds: read.connectionIds,
      validateCurrent: async () => {
        const credentials = await resolveCanopyCloudCredentialContext();
        if (
          latest?.digest !== read.digest ||
          latest.owner !== read.owner ||
          credentialOwner(credentials) !== read.owner ||
          credentials.account?.id !== read.accountId
        )
          throw new Error('The account list changed.');
      },
      onChanged: reloadInEveryWindow,
    },
    projectIds,
  );
  return failures;
}

export function mcpScopeAccountsRead(
  snapshot: McpScopeAccountsSnapshot | null,
): Promise<void> {
  if (snapshot === null) {
    latest = undefined;
    walked = undefined;
    holds.clear();
    failed.clear();
    return chain;
  }
  const read: Read = {
    ...snapshot,
    digest: digestOf(snapshot),
    readAt: Date.now(),
  };
  latest = read;
  for (const claim of read.claims) {
    const hold = holds.get(holdKey(claim));
    if (hold?.claimId === claim.claimId && hold.accountId === read.accountId)
      holds.delete(holdKey(claim));
  }
  if (!watchingWrites) {
    watchingWrites = true;
    subscribeWorkspaceConfigWritten(projectWritten);
  }
  if (!walkDue(read) && failed.size === 0) return chain;
  return enqueue(async () => {
    if (latest?.digest !== read.digest || latest.owner !== read.owner) return;
    if (walkDue(read)) {
      walked = undefined;
      const failures = await fill(read);
      walked = { digest: read.digest, at: Date.now() };
      failed.clear();
      failures.forEach((id) => failed.add(id));
    } else if (failed.size > 0) {
      const retry = [...failed];
      failed.clear();
      (await fill(read, retry)).forEach((id) => failed.add(id));
    }
  });
}

function walkDue(read: Read): boolean {
  return (
    walked?.digest !== read.digest ||
    (read.claims.length > 0 && Date.now() - walked.at > REWALK_MS)
  );
}

function projectWritten(workspaceId: string): void {
  if (!latest?.claims.length) return;
  written.add(workspaceId);
  void enqueue(async () => {
    const projectIds = [...written];
    written.clear();
    if (projectIds.length === 0) return;
    if (latest !== undefined && Date.now() - latest.readAt > FRESH_MS)
      await listAccountMcpConnections().catch((error: unknown) => {
        projectIds.forEach((id) => failed.add(id));
        throw error;
      });
    const read = latest;
    if (!read?.claims.length) return;
    if (Date.now() - read.readAt > FRESH_MS)
      projectIds.forEach((id) => failed.add(id));
    else (await fill(read, projectIds)).forEach((id) => failed.add(id));
  });
}

export function startMcpScopeAccountFills(): void {
  subscribeMcpScopeAccounts(mcpScopeAccountsRead);
}

async function signedInScopeAccounts(): Promise<Pick<
  McpScopeAccountsSnapshot,
  'accountId' | 'storedClaims' | 'connectionIds'
> | null> {
  const snapshot = latest;
  const credentials = await resolveCanopyCloudCredentialContext();
  return snapshot !== undefined &&
    snapshot.owner === credentialOwner(credentials) &&
    snapshot.accountId === credentials.account?.id
    ? snapshot
    : null;
}

function storedScopeClaim(
  accounts: Pick<McpScopeAccountsSnapshot, 'storedClaims'>,
  scopeKey: string,
  serverKey: string,
): McpScopeProjectsRead['claim'] {
  return (
    accounts.storedClaims.find(
      (claim) => claim.scopeKey === scopeKey && claim.serverKey === serverKey,
    ) ?? null
  );
}

export async function readMcpScopeProjects(
  request: McpScopeProjectsRequest,
): Promise<McpScopeProjectsRead | null> {
  const { serverKey, scopeKey } = request;
  if (request.releaseHold !== undefined)
    releaseMcpScopeClaimHold({
      scopeKey,
      serverKey,
      claimId: request.releaseHold,
    });
  if (request.fresh === true) invalidateAccountMcpConnections();
  try {
    await listAccountMcpConnectionsOnMain(true);
  } catch {
    return null;
  }
  const accounts = await signedInScopeAccounts();
  if (accounts === null) return null;
  const projects: McpScopeProjectsRead['projects'][number][] = [];
  const scoped = await readScopeProjectsInDaemon(
    { serverKey, scopeKey, projectIds: [...request.projectIds] },
    accounts.accountId,
  );
  for (const row of scoped.projects) {
    const { projectId, organization: owner } = row;
    const organization = owner
      ? await organizationLayerForWorkspace(
          projectId,
          connectorScopeForOwnership({
            authority: 'ok',
            owner: { type: 'organization', ...owner },
          }),
        )
      : undefined;
    projects.push({
      projectId,
      storedFill: row.storedFill,
      sharedChat: row.unreadable
        ? false
        : await projectMayHoldSharedRun(projectId),
      otherChoice:
        row.otherChoice ||
        (owner !== undefined && organization === undefined) ||
        (organization?.layer.mcpServerRefs ?? []).some(
          (ref) => ref.serverId === serverKey,
        ),
    });
  }
  if ((await signedInScopeAccounts()) !== accounts) return null;
  return {
    accountId: accounts.accountId,
    claim: storedScopeClaim(accounts, scopeKey, serverKey),
    liveConnectionIds: [...accounts.connectionIds],
    projects,
  };
}

function refused(message: string): WorkspacePluginsRefusedError {
  return new WorkspacePluginsRefusedError('invalid-change', message);
}

export async function excludeMcpScopeClaimProjects(
  request: McpScopeClaimProjectsExclusion,
): Promise<void> {
  const { accountId, scopeKey, serverKey, claimId } = request;
  if (request.projects.length === 0) return;
  holdMcpScopeClaims({ accountId, scopeKey, serverKey, claimId });
  const validateCurrent = async (): Promise<void> => {
    const credentials = await resolveCanopyCloudCredentialContext();
    if (credentials.account?.id !== accountId)
      throw refused('You signed in to another account.');
  };
  try {
    await validateCurrent();
    await requireStoredClaim(request);
    await stampExclusions(request, validateCurrent);
  } catch (error) {
    releaseMcpScopeClaimHold({ scopeKey, serverKey, claimId });
    throw error;
  }
}

async function requireStoredClaim({
  accountId,
  scopeKey,
  serverKey,
  expectedClaimId,
}: McpScopeClaimProjectsExclusion): Promise<void> {
  invalidateAccountMcpConnections();
  await listAccountMcpConnectionsOnMain(true);
  const accounts = await signedInScopeAccounts();
  const stored =
    accounts?.accountId === accountId
      ? (storedScopeClaim(accounts, scopeKey, serverKey)?.claimId ?? null)
      : undefined;
  if (stored !== expectedClaimId)
    throw refused(
      'The account for all projects changed. Check it and try again.',
    );
}

async function stampExclusions(
  {
    accountId,
    scopeKey,
    serverKey,
    claimId,
    projects,
  }: McpScopeClaimProjectsExclusion,
  validateCurrent: () => Promise<void>,
): Promise<void> {
  const plan = await prepareScopeExclusionsInDaemon(
    {
      serverKey,
      scopeKey,
      claimId,
      projectIds: projects.map(({ projectId }) => projectId),
    },
    accountId,
  );
  const byProject = new Map(plan.projects.map((row) => [row.projectId, row]));
  for (const { projectId, storedFill } of projects) {
    const row = byProject.get(projectId);
    await updateWorkspacePlugins({
      workspaceId: projectId,
      change: {
        kind: 'applyMcpScopeAccounts',
        apply: (config, { ownerMalformed }) => {
          if (
            !row ||
            ownerMalformed ||
            mcpScopeKeyForOwner(config.owner) !== scopeKey
          )
            throw refused('A project left out is no longer in this scope.');
          const own = config.mcpScopeFills?.[accountId] ?? {};
          if (
            !isDeepStrictEqual(own[serverKey], storedFill) ||
            !isDeepStrictEqual(row.previous, storedFill) ||
            row.stamp.claimId !== claimId ||
            row.stamp.scopeKey !== scopeKey
          )
            throw refused('A project changed. Check it and try again.');
          if (own[serverKey]?.claimId === claimId)
            return Promise.resolve(false);
          config.mcpScopeFills = {
            ...config.mcpScopeFills,
            [accountId]: {
              ...own,
              [serverKey]: row.stamp,
            },
          };
          return Promise.resolve(true);
        },
      },
      source: 'mcp_scope_accounts',
      validateCurrent,
    });
  }
}
