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

// ---------------------------------------------------------------------------
// Runs the "All projects" fill on this computer (CAN-7661): for every project
// after each account list the cloud sends, and for a project whose config was
// just written. One run at a time; nothing is shown to the person.
// ---------------------------------------------------------------------------

/** How old a list may be before a written project waits for a newer one. */
const FRESH_MS = 60_000;
/** While there are claims, how often every project is asked again. */
const REWALK_MS = 10 * 60_000;
/** How long a save between its exclusions and its claim holds other claims. */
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

/** A claim a Projects editor save is about to make (CAN-8553). */
export interface McpScopeClaimHold {
  readonly accountId: string;
  readonly scopeKey: string;
  readonly serverKey: string;
  readonly claimId: string;
}

/** Holds by scope and server; a second save's hold replaces the first's. */
const holds = new Map<string, McpScopeClaimHold & { readonly until: number }>();

function holdKey(
  hold: Pick<McpScopeClaimHold, 'scopeKey' | 'serverKey'>,
): string {
  return `${hold.scopeKey}\n${hold.serverKey}`;
}

/**
 * Until the claim `hold` names is listed, or the save gives it up, this
 * computer applies no other claim of its scope and server. A save records
 * its left-out projects first, and each of those writes starts a fill: the
 * claim it replaces would otherwise answer them again, and the new claim
 * would then move them.
 */
function holdMcpScopeClaims(hold: McpScopeClaimHold): void {
  holds.set(holdKey(hold), { ...hold, until: Date.now() + HOLD_MS });
}

/**
 * The save gave up its claim (refused): every claim applies again, and the
 * projects are asked again from the last list.
 */
export function releaseMcpScopeClaimHold(
  hold: Pick<McpScopeClaimHold, 'scopeKey' | 'serverKey' | 'claimId'>,
): void {
  if (holds.get(holdKey(hold))?.claimId !== hold.claimId) return;
  holds.delete(holdKey(hold));
  walked = undefined;
  if (latest !== undefined) void mcpScopeAccountsRead(latest);
}

/**
 * Whether no hold keeps `claim` back from `accountId`'s projects now. Asked
 * inside each project's write, so a walk that started before a save still
 * sees its hold. Ended holds are dropped.
 */
function admitted(accountId: string, claim: McpScopeClaim): boolean {
  const hold = holds.get(holdKey(claim));
  if (hold === undefined) return true;
  if (hold.until <= Date.now()) {
    // Its save gave up long ago: the next list asks every project again.
    holds.delete(holdKey(claim));
    walked = undefined;
    return true;
  }
  return hold.accountId !== accountId || hold.claimId === claim.claimId;
}

/** The list's content, whatever order it came in. */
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

/**
 * Queues `run` after every earlier one. Queued from outside the caller's
 * storage admission, commit scope and lock-free step: a project's write
 * announces itself from inside them, even under a manifest lock (a returning
 * chat's save), and its fill runs later, on its own, waiting for that lock
 * like any other writer.
 */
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

/** Each window reloads the project, so a save there starts from the fill. */
function reloadInEveryWindow(workspaceId: string): void {
  sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, { workspaceId });
}

/** Fills `projectIds` (every project when undefined) from `read`. */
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
      // Stops once the person signs in as someone else, or a list with other
      // claims or accounts arrives.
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

/**
 * Takes one account list fetched from the cloud, or null for one without
 * claims to give (an older cloud, another account, signed out). Answers once
 * every run queued so far has ended.
 */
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
  // A list naming the held claim ends the hold: its save landed.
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
    // A newer list with other content queued its own run.
    if (latest?.digest !== read.digest || latest.owner !== read.owner) return;
    if (walkDue(read)) {
      // A walk cut off part way leaves projects of this list, so the next
      // list walks again, whatever its content.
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

/** Every project is asked for new content, and again now and then. */
function walkDue(read: Read): boolean {
  return (
    walked?.digest !== read.digest ||
    (read.claims.length > 0 && Date.now() - walked.at > REWALK_MS)
  );
}

/** A project's config was written: a new, moved or edited project. */
function projectWritten(workspaceId: string): void {
  if (!latest?.claims.length) return;
  written.add(workspaceId);
  void enqueue(async () => {
    const projectIds = [...written];
    written.clear();
    if (projectIds.length === 0) return;
    // An old list can name a claim since ended: read a newer one first. One
    // that can't be read leaves them for the next list.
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

/** Fills from every account list main fetches from now on. */
export function startMcpScopeAccountFills(): void {
  subscribeMcpScopeAccounts(mcpScopeAccountsRead);
}

// ---------------------------------------------------------------------------
// The Projects editor's "All projects" on this computer (CAN-8553): what each
// project of a scope recorded for a connector's claims, and the exclusions a
// save records before its claim.
// ---------------------------------------------------------------------------

/** The list the runner last took, while it is the signed-in account's. */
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

/**
 * The scope's stored claim of `serverKey`, whatever its account's state, so a
 * save names the claim it replaces: the claims the runner fills from leave
 * out one whose account is turned off or disconnected, yet the cloud refuses
 * a claim that doesn't name it.
 */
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

/**
 * The selected scope's projects among `projectIds`, each with what it holds
 * for `serverKey`'s claims, and the scope's stored claim. Null without a
 * signed-in account whose cloud lists claims: the editor then offers no "All
 * projects".
 * `fresh` reads the account list again first, so the fill runner has the
 * claim a save just made or ended.
 */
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
  // A refresh under the same account can also replace the stored claim.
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

/**
 * Records each project as answered for a claim about to be made, without
 * its account (CAN-8553), before the claim exists: a save cut off between
 * them leaves the projects off, never filled. First the account list is read
 * again, and the save refused unless the scope's stored claim is still the
 * one it replaces, which the cloud requires of the claim. Each write checks
 * the signed-in account is the one the editor read, the project is still of
 * the claim's scope, and its record is still what the editor read: a fill
 * since refuses it, and the editor reads again. Until the claim is listed, no
 * other claim of the scope and server reaches a project here.
 *
 * A claim refused after this, by a change on another device meanwhile, leaves
 * its projects recorded for a claim that never lands: the claim they had
 * before then keeps each as it was, giving none an account it didn't have,
 * and only an account it was about to add stays off, as the person chose.
 */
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
    // No claim follows: every claim applies here again.
    releaseMcpScopeClaimHold({ scopeKey, serverKey, claimId });
    throw error;
  }
}

/** Refuses unless the scope's stored claim, read again now, is `expectedClaimId`. */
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
          // Recheck the daemon's preimage and the editor's snapshot under
          // the existing W5 manifest reservation. Never rebase a stale stamp.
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
