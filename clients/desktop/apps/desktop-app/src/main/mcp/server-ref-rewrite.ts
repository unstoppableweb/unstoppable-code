import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkspaceConfigFile } from '@canopy/desktop-shared/types';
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
import { rewriteMcpRefsInDaemon } from '../lib/daemon-mcp-server-route';
import {
  rewriteMcpSelections,
  type McpServerRefMatcher as RefMatcher,
} from '@canopy/core-runtime/node/catalog/mcp-server-ref-matching';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  inMcpRefRewritePhase,
  recordMcpRefRewriteFailure,
} from './server-ref-rewrite-outcome';

export const MCP_SERVER_REF_REWRITE_INCOMPLETE =
  "Couldn't point every chat on this device at the moved server. Try again.";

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

function rewriteScopeChats(
  scope: { workspaceId: string; worktreeId: string },
  from: readonly RefMatcher[],
  to: McpServerRef,
): Promise<number> {
  return rewriteMcpRefsInDaemon({
    scope,
    from: [...from],
    to: { serverId: to.serverId, configId: to.configId },
  });
}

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
    const mayReference = await readChatStorageDiscoveryIndex(
      workspaceRoot,
      scopeId,
    )
      .then((index): boolean =>
        index.tabs.some(
          (tab): boolean =>
            typeof tab.id === 'string' && tabReferences(tab, from),
        ),
      )
      .catch((): boolean => true);
    if (!mayReference) continue;
    try {
      rewritten += await inMcpRefRewritePhase('chatRewrite', () =>
        rewriteScopeChats(
          {
            workspaceId,
            worktreeId: worktreeIdForStorageKey(workspaceId, scopeId),
          },
          from,
          to,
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

interface McpScopeAccounts {
  readonly accountId: string;
  readonly claims: readonly McpScopeClaim[];
  readonly connectionIds: readonly string[];
  readonly organizationServerKeys: readonly string[];
}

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

async function claimsForProject(
  workspaceId: string,
  config: WorkspaceConfigFile,
  change: McpScopeAccounts,
): Promise<readonly McpScopeClaim[]> {
  const claims = unansweredMcpScopeClaims(config, change);
  if (claims.length === 0 || mcpScopeProjectSkipped(config)) return [];
  return (await projectMayHoldSharedRun(workspaceId)) ? [] : claims;
}

export async function fillMcpScopeAccounts(
  accounts: Omit<McpScopeAccounts, 'organizationServerKeys'> & {
    readonly validateCurrent: () => Promise<void>;
    readonly onChanged?: (workspaceId: string) => void;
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
