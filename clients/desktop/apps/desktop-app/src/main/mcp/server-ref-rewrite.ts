import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  PersistedChatTab,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import type {
  McpServerRef,
  RewriteMcpServerRefsRequest,
  RewriteMcpServerRefsResponse,
} from '@canopy/execution-engine/types/mcp-servers';
import { bumpGlobalPluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import {
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
} from '../lib/chat-storage-discovery';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { outsideW5CommitScope } from '../lib/w5-commit-scope';
import { withinW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';
import { keepWorkspaceMcpServerChoices } from '../lib/inherited-plugin-defaults-normalization';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getAppWorkspacesRootDir, getWorkspacesRootDir } from '../lib/paths';
import { isErrnoException } from '../lib/type-guards';
import { broadcastPreferencesSynced } from '../lib/preferences-broadcast';
import {
  projectPreferencesForRuntime,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { readWorkspaceConfigDetailed } from '../lib/workspace-persistence';
import {
  normalizeDefaultPluginSelections,
  updateWorkspacePlugins,
} from '../lib/workspace-plugin-defaults';
import { hasLegacyAccountMcpRefs } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  decideScopeAccountFill,
  isFilledMcpRef,
  type McpScopeClaim,
  type McpScopeFill,
} from '@canopy/protocol/canopy-core';
import type { McpAccountSelectionRef } from '@canopy/protocol/mcp-servers';
import { mcpScopeKeyForOwner } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
import { organizationLayerForWorkspace } from '../organization-capabilities/service';
import { projectMayHoldSharedRun } from './shared-run-chats';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { rewriteMcpRefsInDaemon } from '../lib/daemon-mcp-server-route';
import { getChatStateService } from '../services/chat-state-service';
import {
  rewriteMcpSelections,
  rewriteMcpTombstones,
  type McpServerRefMatcher as RefMatcher,
} from '@canopy/core-runtime/node/catalog/mcp-server-ref-matching';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  inMcpRefRewritePhase,
  recordMcpRefRewriteFailure,
} from './server-ref-rewrite-outcome';

export const MCP_SERVER_REF_REWRITE_INCOMPLETE =
  "Couldn't point every chat on this device at the moved server. Try again.";

function rewriteChatTab(
  tab: PersistedChatTab,
  from: readonly RefMatcher[],
  to: McpServerRef,
): PersistedChatTab | null {
  const selections = tab.pluginSelections
    ? rewriteMcpSelections(tab.pluginSelections, from, to)
    : null;
  const tombstones = tab.disabledGlobalPluginSelections
    ? rewriteMcpTombstones(tab.disabledGlobalPluginSelections, from, to)
    : null;
  if (!selections && !tombstones) return null;
  return {
    ...tab,
    ...(selections ? { pluginSelections: selections } : {}),
    ...(tombstones ? { disabledGlobalPluginSelections: tombstones } : {}),
  };
}

// An index ref without a readable config id may still match, so it is kept.
function indexRefMatches(value: unknown, from: readonly RefMatcher[]): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const serverId: unknown = Reflect.get(value, 'serverId');
  const configId: unknown = Reflect.get(value, 'configId');
  return from.some(
    (matcher): boolean =>
      matcher.serverId === serverId &&
      (matcher.configId === undefined ||
        typeof configId !== 'string' ||
        matcher.configId === configId),
  );
}

/** Whether a discovery-index tab (untyped JSON) references the server. */
function tabReferences(
  tab: Record<string, unknown>,
  from: readonly RefMatcher[],
): boolean {
  return ['pluginSelections', 'disabledGlobalPluginSelections'].some(
    (field): boolean => {
      const value = tab[field];
      if (typeof value !== 'object' || value === null) return false;
      const refs: unknown = Reflect.get(value, 'mcpServerRefs');
      const preferences: unknown = Reflect.get(value, 'mcpHttpAuthPreferences');
      return (
        (Array.isArray(refs) &&
          refs.some((ref: unknown): boolean => indexRefMatches(ref, from))) ||
        (Array.isArray(preferences) &&
          preferences.some(
            (preference: unknown): boolean =>
              typeof preference === 'object' &&
              preference !== null &&
              indexRefMatches(Reflect.get(preference, 'target'), from),
          ))
      );
    },
  );
}

async function workspaceIds(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry): boolean => entry.isDirectory())
      .map((entry): string => entry.name);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function rewriteGlobalDefaults(
  from: readonly RefMatcher[],
  to: McpServerRef,
): Promise<boolean> {
  let changed = false;
  const preferences = await updatePreferencesFile((latest) => {
    changed = false;
    if (!latest.globalPluginSelections) return null;
    const next = rewriteMcpSelections(latest.globalPluginSelections, from, to);
    if (!next) return null;
    changed = true;
    return { globalPluginSelections: next };
  });
  if (changed) {
    bumpGlobalPluginDefaultsRevision();
    broadcastPreferencesSynced(preferences, projectPreferencesForRuntime);
  }
  return changed;
}

/**
 * Project and Cowork defaults move through the typed plugins boundary
 * (`core.workspace.plugins.update`, CAN-3817), which rewrites the manifest
 * it reads inside the workspace's write queue.
 */
async function rewriteWorkspaceDefaults(
  workspaceId: string,
  from: readonly RefMatcher[],
  to: McpServerRef,
): Promise<boolean> {
  const { written } = await updateWorkspacePlugins({
    workspaceId,
    change: { kind: 'replaceMcpServerRefs', from, to },
    source: 'mcp_server_move',
  });
  return written;
}

async function rewriteScopeChats(
  scope: { projectId: string; worktreeId: string },
  from: readonly RefMatcher[],
  to: McpServerRef,
  tabIds: readonly string[] | null,
): Promise<number> {
  if (tabIds?.length === 0) return 0;
  if (selectAgentHostRoute() === 'daemon') {
    return rewriteMcpRefsInDaemon({
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      from: [...from],
      to: { serverId: to.serverId, configId: to.configId },
    });
  }
  const chatState = getChatStateService();
  if (tabIds === null) {
    let rewritten = 0;
    await chatState.updateCompatibilityTabs(scope, (tabsFile) => {
      rewritten = 0;
      const tabs = tabsFile.tabs.map((tab): PersistedChatTab => {
        const next = rewriteChatTab(tab, from, to);
        if (!next) return tab;
        rewritten += 1;
        return next;
      });
      return rewritten > 0 ? { ...tabsFile, tabs } : tabsFile;
    });
    return rewritten;
  }
  let rewritten = 0;
  for (const chatId of tabIds) {
    const { updated } = await chatState.updateCompatibilityTab(
      scope,
      chatId,
      (tab): PersistedChatTab | null => rewriteChatTab(tab, from, to),
      undefined,
      { metadataOnly: true },
    );
    if (updated) rewritten += 1;
  }
  return rewritten;
}

/**
 * Saved chats go through the chat state service, the only writer of their
 * canonical storage. The read-only discovery index picks the affected tabs so
 * untouched scopes are never loaded; a scope whose index can't be read is
 * loaded in full instead of skipped.
 */
async function rewriteWorkspaceChats(
  workspaceRoot: string,
  workspaceId: string,
  from: readonly RefMatcher[],
  to: McpServerRef,
): Promise<{ rewritten: number; failedScopes: number; errors: unknown[] }> {
  let rewritten = 0;
  let failedScopes = 0;
  const errors: unknown[] = [];
  for (const scopeId of await inMcpRefRewritePhase('scopeEnumeration', () =>
    chatStorageScopeIds(workspaceRoot),
  )) {
    const tabIds = await readChatStorageDiscoveryIndex(workspaceRoot, scopeId)
      .then((index): string[] =>
        index.tabs
          .filter((tab): boolean => tabReferences(tab, from))
          .map((tab): unknown => tab.id)
          .filter((id): id is string => typeof id === 'string'),
      )
      .catch((): null => null);
    try {
      rewritten += await inMcpRefRewritePhase('chatRewrite', () =>
        rewriteScopeChats(
          {
            projectId: workspaceId,
            worktreeId: worktreeIdForStorageKey(workspaceId, scopeId),
          },
          from,
          to,
          tabIds,
        ),
      );
    } catch (error) {
      failedScopes += 1;
      errors.push(error);
      logMainProcessWarn('[mcp-server-ref-rewrite] chat rewrite failed', {
        workspaceId,
        scopeId,
        error,
      });
    }
  }
  return { rewritten, failedScopes, errors };
}

/** One read of a Canopy account's connections and "All projects" choices. */
interface McpScopeAccounts {
  /** The Canopy account's external id. */
  readonly accountId: string;
  /** Its choices, only for scopes it is a member of now. */
  readonly claims: readonly McpScopeClaim[];
  /** Every connection it has, whatever its state. */
  readonly connectionIds: readonly string[];
  /** The servers the project's organization shares a connection of. */
  readonly organizationServerKeys: readonly string[];
}

/**
 * Takes out what earlier fills put in the project for another Canopy account,
 * or for a connection since removed, then gives it its scope's accounts
 * (CAN-7661). Defaults and fills change in this one write, and what the
 * person did stays: see `decideScopeAccountFill`. Answers the servers given
 * an account, or null when nothing changed.
 */
function applyMcpScopeAccounts(
  config: WorkspaceConfigFile,
  change: McpScopeAccounts,
): string[] | null {
  const stored = config.defaultPluginSelections?.mcpServerRefs ?? [];
  const connections = new Set(change.connectionIds);
  let refs: readonly McpAccountSelectionRef[] = stored;
  const fills: Record<string, Record<string, McpScopeFill>> = {};
  let changed = false;
  for (const [accountId, byServer] of Object.entries(
    config.mcpScopeFills ?? {},
  )) {
    const kept = (fills[accountId] = { ...byServer });
    for (const [serverKey, fill] of Object.entries(byServer)) {
      if (fill.filled === null) continue;
      const others = refs.filter(
        (ref) => !isFilledMcpRef(ref, serverKey, fill),
      );
      if (others.length === refs.length)
        // Turned off. Forget the account, so this can't name the same ref
        // once another account puts it there.
        kept[serverKey] = { ...fill, filled: null };
      else if (
        accountId !== change.accountId ||
        !connections.has(fill.filled.connectionId)
      ) {
        refs = others;
        delete kept[serverKey];
      } else continue;
      changed = true;
    }
  }

  const own = (fills[change.accountId] ??= {});
  const filled: string[] = [];
  for (const claim of change.claims) {
    const { serverKey } = claim;
    if (!connections.has(claim.connectionId)) continue;
    const decision = decideScopeAccountFill(
      {
        ...mcpScopeFillInput(
          config,
          refs,
          serverKey,
          change.organizationServerKeys,
        ),
        storedFill: own[serverKey],
      },
      claim,
      connections,
    );
    if (decision.kind === 'none') continue;
    own[serverKey] = decision.fill;
    if (decision.kind === 'fill') {
      refs = decision.refs;
      filled.push(serverKey);
    }
    changed = true;
  }
  if (!changed) return null;
  config.mcpScopeFills = fills;
  if (refs !== stored)
    config.defaultPluginSelections = {
      ...(config.defaultPluginSelections ??
        normalizeDefaultPluginSelections(undefined)),
      mcpServerRefs: [...refs],
    };
  return filled;
}

/**
 * What a project gives `decideScopeAccountFill` for `serverKey` besides its
 * stored fill: its refs, null after a legacy turn-off (which may be of any
 * server), and whether it chose otherwise: turned the server's global default
 * off, or its organization shares a connection of it. The fill and the
 * Projects editor's read both ask this (CAN-8553).
 */
export function mcpScopeFillInput(
  config: WorkspaceConfigFile,
  refs: readonly McpAccountSelectionRef[],
  serverKey: string,
  organizationServerKeys: readonly string[],
): {
  readonly refs: readonly McpAccountSelectionRef[] | null;
  readonly hasOtherChoice: boolean;
} {
  const turnedOff = config.disabledGlobalPluginSelections?.mcpServerRefs ?? [];
  return {
    refs: hasLegacyAccountMcpRefs({ mcpServerRefs: turnedOff }) ? null : refs,
    hasOtherChoice:
      organizationServerKeys.includes(serverKey) ||
      turnedOff.some((ref) => ref.serverId === serverKey),
  };
}

/**
 * Whether a project takes no claim now, whatever it holds: temporary, or cut
 * off from its organization. One that lost its organization only looks
 * Personal, until the person moves it back there themselves; neither record
 * is ever cleared.
 */
export function mcpScopeProjectSkipped(config: WorkspaceConfigFile): boolean {
  const { owner, detachedOwner, ownershipTransfer } = config;
  const cutOff =
    !owner &&
    detachedOwner !== undefined &&
    !(
      Date.parse(ownershipTransfer?.movedBackAt ?? '') >
      Date.parse(detachedOwner.detachedAt)
    );
  return cutOff || config.temporary === true;
}

/** The claims of a project's own scope that it has not answered (CAN-7661). */
function unansweredMcpScopeClaims(
  config: WorkspaceConfigFile,
  accounts: Pick<McpScopeAccounts, 'accountId' | 'claims'>,
): readonly McpScopeClaim[] {
  const scopeKey = mcpScopeKeyForOwner(config.owner);
  const answered = config.mcpScopeFills?.[accounts.accountId];
  return accounts.claims.filter(
    (claim) =>
      claim.scopeKey === scopeKey &&
      answered?.[claim.serverKey]?.claimId !== claim.claimId,
  );
}

/**
 * The claims a project may take now (CAN-7661): none while it is temporary,
 * cut off from its organization, or may hold a shared run. The one place that
 * decides which projects "All projects" reaches. A project left out records
 * nothing, so it is asked again at the next read.
 */
async function claimsForProject(
  workspaceId: string,
  config: WorkspaceConfigFile,
  change: McpScopeAccounts,
): Promise<readonly McpScopeClaim[]> {
  const claims = unansweredMcpScopeClaims(config, change);
  if (claims.length === 0 || mcpScopeProjectSkipped(config)) return [];
  // Shared runs are published again as they go on, so what a turn reads
  // through the account could reach the people they are shared with.
  return (await projectMayHoldSharedRun(workspaceId)) ? [] : claims;
}

/**
 * Gives every project on this computer its scope's "All projects" account
 * (CAN-7661), each once per choice, and takes out accounts an earlier fill
 * added for another Canopy account or a connection since removed. Run it on
 * each read of the account list, and for a project whose config was written.
 * `validateCurrent` throws once the read is no longer the current one: the
 * rest then waits for the next. A project that fails is left as it was.
 */
export async function fillMcpScopeAccounts(
  accounts: Omit<McpScopeAccounts, 'organizationServerKeys'> & {
    readonly validateCurrent: () => Promise<void>;
    /** Told of each project as its write lands, also when the walk stops. */
    readonly onChanged?: (workspaceId: string) => void;
    /**
     * Whether a claim may reach a project now, asked inside each project's
     * write: a Projects editor save holds other claims back meanwhile.
     */
    readonly admits?: (claim: McpScopeClaim) => boolean;
  },
  projectIds?: readonly string[],
): Promise<{ changed: string[]; failed: string[] }> {
  const { validateCurrent, onChanged } = accounts;
  const changed: string[] = [];
  const failed: string[] = [];
  for (const workspaceId of projectIds ??
    (await workspaceIds(getWorkspacesRootDir()))) {
    await validateCurrent();
    try {
      const { authority, config } =
        await readWorkspaceConfigDetailed(workspaceId);
      if (authority !== 'ok') continue;
      // Read only for a project with something to take: it can ask the cloud.
      // One whose shared connections aren't known yet takes nothing now.
      let claims = unansweredMcpScopeClaims(config, accounts);
      const organization =
        config.owner && claims.length > 0
          ? await organizationLayerForWorkspace(
              workspaceId,
              connectorScopeForOwnership({ authority, owner: config.owner }),
            )
          : undefined;
      if (config.owner && !organization) claims = [];
      const shared = organization?.layer.mcpServerRefs ?? [];
      const organizationServerKeys = shared.map(({ serverId }) => serverId);
      const read = { ...accounts, claims, organizationServerKeys };
      const { written } = await updateWorkspacePlugins({
        workspaceId,
        change: {
          kind: 'applyMcpScopeAccounts',
          apply: async (current, { ownerMalformed }) => {
            const before = { ...current };
            const filled = applyMcpScopeAccounts(current, {
              ...read,
              claims: ownerMalformed
                ? []
                : (await claimsForProject(workspaceId, current, read)).filter(
                    (claim) => accounts.admits?.(claim) ?? true,
                  ),
            });
            if (filled === null) return false;
            // First the chats: what this saves gives them the same accounts
            // under the old defaults, so a fill cut off here changes nothing.
            // Their writes are their own, not part of a caller's commit.
            if (filled.length > 0) {
              await validateCurrent();
              await outsideStorageAdmission(() =>
                outsideW5CommitScope(() =>
                  withinW5LockFreeStep(
                    "a fill's chats are kept under the manifest lock",
                    () =>
                      keepWorkspaceMcpServerChoices(
                        workspaceId,
                        before,
                        current,
                        filled,
                      ),
                  ),
                ),
              );
            }
            return true;
          },
        },
        source: 'mcp_scope_accounts',
        validateCurrent,
      });
      if (written) {
        changed.push(workspaceId);
        onChanged?.(workspaceId);
      }
    } catch (error) {
      await validateCurrent();
      failed.push(workspaceId);
      logMainProcessWarn('[mcp-scope-accounts] project fill failed', {
        workspaceId,
        error,
      });
    }
  }
  return { changed, failed };
}

/**
 * Points desktop global defaults, project and cowork defaults, and saved
 * chat selections (including Bot Work Entries) at `to` instead of the servers
 * in `from`. Cloud project defaults and cloud chats are not on this device
 * and are left alone.
 */
export async function rewriteMcpServerRefs(
  request: RewriteMcpServerRefsRequest,
): Promise<RewriteMcpServerRefsResponse> {
  const from = request.from.filter(
    (matcher): boolean =>
      matcher.serverId !== request.to.serverId ||
      (matcher.configId !== undefined &&
        matcher.configId !== request.to.configId),
  );
  if (from.length === 0)
    return { globalDefaults: false, workspaces: 0, chats: 0 };
  const globalDefaults = await inMcpRefRewritePhase('globalDefaults', () =>
    rewriteGlobalDefaults(from, request.to),
  );
  const root = getWorkspacesRootDir();
  let workspaces = 0;
  let chats = 0;
  let failures = 0;
  const errors: unknown[] = [];
  for (const workspaceId of await inMcpRefRewritePhase(
    'workspaceEnumeration',
    () => workspaceIds(root),
  )) {
    // Only real projects: read-only viewer scopes and stray folders have no
    // readable project config.
    const { authority } = await inMcpRefRewritePhase('workspaceRead', () =>
      readWorkspaceConfigDetailed(workspaceId),
    );
    if (authority !== 'ok') continue;
    try {
      if (
        await inMcpRefRewritePhase('workspaceDefaults', () =>
          rewriteWorkspaceDefaults(workspaceId, from, request.to),
        )
      )
        workspaces += 1;
      const result = await rewriteWorkspaceChats(
        join(root, workspaceId),
        workspaceId,
        from,
        request.to,
      );
      chats += result.rewritten;
      failures += result.failedScopes;
      errors.push(...result.errors);
    } catch (error) {
      failures += 1;
      errors.push(error);
      logMainProcessWarn('[mcp-server-ref-rewrite] project rewrite failed', {
        workspaceId,
        error,
      });
    }
  }
  // Bots live outside the project registry. They still retain selected MCP
  // refs, and must be rewritten before the caller can retire the old server.
  const appRoot = getAppWorkspacesRootDir();
  for (const botProjectId of await inMcpRefRewritePhase(
    'workspaceEnumeration',
    () => workspaceIds(appRoot),
  )) {
    if (!isBotProjectId(botProjectId)) continue;
    const result = await rewriteWorkspaceChats(
      join(appRoot, botProjectId),
      botProjectId,
      from,
      request.to,
    );
    chats += result.rewritten;
    failures += result.failedScopes;
    errors.push(...result.errors);
  }
  // A caller removes the old server once this resolves, so a reference left
  // behind must fail the rewrite rather than dangle.
  if (failures > 0) {
    throw recordMcpRefRewriteFailure(
      new Error(MCP_SERVER_REF_REWRITE_INCOMPLETE),
      'rewrite',
      'rewriteIncomplete',
      errors,
    );
  }
  return { globalDefaults, workspaces, chats };
}
