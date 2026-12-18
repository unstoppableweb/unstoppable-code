import { isDeepStrictEqual } from 'node:util';
import type {
  ArchivedProjectMcpServer,
  ChatTabPluginSelections,
  ChatTabsFile,
  PersistedChatTab,
  PluginSelectionTombstones,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import { hasAnySelections } from '@canopy/desktop-shared/types';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { isFilledMcpRef } from '@canopy/protocol/canopy-core';
import { keepMcpServerChoice } from '@canopy/protocol/mcp-servers';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
import {
  effectiveChatPluginSelections,
  INHERITED_PLUGIN_DEFAULTS_VERSION,
  normalizePluginSelectionTombstones,
  pluginSelectionsEqual,
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { readChatArchiveMetadata } from './chat-archives';
import {
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
} from './chat-storage-discovery';
import { logMainProcessWarn } from './main-process-logging';
import { getWorkspaceDir } from './paths';
import {
  hasPersistedPreferencesFile,
  readPreferencesFileDetailed,
} from './preferences-store';
import { withinW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';
import { outsideW5CommitScope } from './w5-commit-scope';
import { WorkspaceConfigUnreadableError } from '@canopy/core-runtime/node/w5/workspace-manifest-repository';
import {
  getWorkspaceManifestRepository,
  readWorkspaceConfigDetailed,
} from './workspace-persistence';
import { inMcpRefRewritePhase } from '../mcp/server-ref-rewrite-outcome';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

function needsNormalization(tab: {
  kind?: unknown;
  inheritedPluginDefaultsVersion?: unknown;
}): boolean {
  return (
    tab.kind !== 'file' &&
    !(
      typeof tab.inheritedPluginDefaultsVersion === 'number' &&
      tab.inheritedPluginDefaultsVersion >= INHERITED_PLUGIN_DEFAULTS_VERSION
    )
  );
}

/** The layers a legacy chat was already inheriting before normalization. */
interface LegacyInheritedLayers {
  global?: ChatTabPluginSelections;
  projectTombstones?: PluginSelectionTombstones;
}

function asTombstones(
  selections: ChatTabPluginSelections,
): PluginSelectionTombstones {
  return {
    collectionIds: selections.collectionIds,
    skillRefs: selections.skillRefs,
    pluginRefs: selections.pluginRefs,
    mcpServerRefs: selections.mcpServerRefs ?? [],
  };
}

/**
 * One-time move of a legacy chat to live project defaults, against the
 * defaults it has been running under (`projectDefaults`, the ones about to be
 * replaced). The chat keeps exactly the selection it had: copies of those
 * defaults leave its own selection, since the project layer supplies them
 * now, and each of those defaults it didn't have becomes a tombstone, so only
 * defaults added later reach it. What it "had" includes the global layer it
 * already inherited (`inherited`); without it, every default missing from its
 * own selection is turned off. The chat is stamped so this never runs for it
 * again. Returns `null` when the chat is already current.
 */
export function normalizeTabForInheritedPluginDefaults(
  tab: PersistedChatTab,
  projectDefaults: ChatTabPluginSelections | undefined,
  inherited: LegacyInheritedLayers = {},
): PersistedChatTab | null {
  if (!needsNormalization(tab)) return null;
  const next: PersistedChatTab = {
    ...tab,
    inheritedPluginDefaultsVersion: INHERITED_PLUGIN_DEFAULTS_VERSION,
  };
  const defaults = normalizePluginSelections(projectDefaults);
  if (!hasAnySelections(defaults)) return next;
  const own = normalizePluginSelections(tab.pluginSelections);
  const tombstones = normalizePluginSelectionTombstones(
    tab.disabledGlobalPluginSelections,
  );
  const had = effectiveChatPluginSelections({
    local: own,
    global: inherited.global,
    projectTombstones: inherited.projectTombstones,
    chatTombstones: tombstones,
  });
  const stripped = subtractPluginSelections(own, defaults);
  if (tab.pluginSelections && !pluginSelectionsEqual(own, stripped)) {
    next.pluginSelections = stripped;
  }
  // A default the chat chose itself stays on once the project layer
  // supplies it, even where the chat had turned off its global copy.
  const chosenDefaults = subtractPluginSelections(own, stripped);
  const nextTombstones = normalizePluginSelectionTombstones(
    asTombstones(
      unionPluginSelections(
        subtractPluginSelections(
          {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
            ...tombstones,
          },
          chosenDefaults,
        ),
        subtractPluginSelections(defaults, had),
      ),
    ),
  );
  if (nextTombstones) next.disabledGlobalPluginSelections = nextTombstones;
  else delete next.disabledGlobalPluginSelections;
  return next;
}

/** A scope's open and archived chats as indexed, without loading the scope. */
async function readIndexedChats(
  projectId: string,
  scopeId: string,
): Promise<object[]> {
  const root = getWorkspaceDir(projectId);
  const worktreeId = worktreeIdForStorageKey(projectId, scopeId);
  const { tabs } = await readChatStorageDiscoveryIndex(root, scopeId);
  const { archived } = await readChatArchiveMetadata(projectId, worktreeId);
  return [...tabs, ...archived.map(({ tab }) => tab)];
}

/** Whether a fill of `serverKeys` may have to change a chat, as indexed. */
function mayNeedFillChange(
  tab: object,
  serverKeys: readonly string[],
): boolean {
  const saved = JSON.stringify(tab);
  return (
    needsNormalization(tab) ||
    saved.includes('"account:') ||
    serverKeys.some((serverKey) => saved.includes(JSON.stringify(serverKey)))
  );
}

/**
 * The chat for when "All projects" gives its project another account
 * (CAN-7661): one that made its own choice for the server keeps exactly the
 * accounts it runs with now ({@link keepMcpServerChoice}). Null when nothing
 * changes. It runs before the project's defaults change, and what it saves
 * gives the chat the same accounts under the old ones, so a fill cut off in
 * between changes nothing.
 */
function keepTabMcpServerChoices(
  tab: PersistedChatTab,
  previous: WorkspaceConfigFile,
  next: WorkspaceConfigFile,
  global: ChatTabPluginSelections | undefined,
  serverKeys: readonly string[],
): PersistedChatTab | null {
  const connectorScope = connectorScopeForOwnership({
    authority: 'ok',
    owner: next.owner,
  });
  let kept: PersistedChatTab | null = null;
  for (const serverKey of serverKeys) {
    const chat: PersistedChatTab = kept ?? tab;
    const local = normalizePluginSelections(chat.pluginSelections);
    const tombstones = normalizePluginSelectionTombstones(
      chat.disabledGlobalPluginSelections,
    );
    const choice = {
      added: local.mcpServerRefs ?? [],
      removed: tombstones?.mcpServerRefs ?? [],
    };
    const choices = keepMcpServerChoice(
      choice,
      serverKey,
      effectiveChatPluginSelections({
        global,
        connectorScope,
        projectDefaults: previous.defaultPluginSelections,
        projectTombstones: previous.disabledGlobalPluginSelections,
        local,
        chatTombstones: tombstones,
      }).mcpServerRefs ?? [],
      next.defaultPluginSelections?.mcpServerRefs ?? [],
    );
    if (choices === null || isDeepStrictEqual(choices, choice)) continue;
    kept = {
      ...chat,
      pluginSelections: { ...local, mcpServerRefs: [...choices.added] },
      disabledGlobalPluginSelections: normalizePluginSelectionTombstones({
        ...tombstones,
        mcpServerRefs: choices.removed,
      }),
    };
  }
  return kept;
}

/**
 * The global layer legacy chats inherited, from the preferences file itself.
 * Only a data directory without any preferences has no global layer: a file
 * that can't be read, or one missing while its last good copy remains, would
 * make every global default a chat inherited look like one it lacked.
 */
async function readInheritedGlobalLayer(): Promise<
  ChatTabPluginSelections | undefined
> {
  const { preferences, authority } = await readPreferencesFileDetailed();
  if (
    authority === 'unreadable' ||
    (authority === 'absent' && (await hasPersistedPreferencesFile()))
  )
    return inMcpRefRewritePhase(
      'normalization',
      () =>
        Promise.reject(new Error('Could not read the global plugin defaults')),
      'rewriteFailed',
    );
  return preferences.globalPluginSelections
    ? normalizePluginSelections(preferences.globalPluginSelections)
    : undefined;
}

function normalizeTabsFile(
  tabsFile: ChatTabsFile,
  projectDefaults: ChatTabPluginSelections | undefined,
  inherited: LegacyInheritedLayers,
): ChatTabsFile {
  let changed = false;
  const tabs = tabsFile.tabs.map((tab) => {
    const next = normalizeTabForInheritedPluginDefaults(
      tab,
      projectDefaults,
      inherited,
    );
    if (!next) return tab;
    changed = true;
    return next;
  });
  return changed ? { ...tabsFile, tabs } : tabsFile;
}

/**
 * Normalizes every legacy chat of a workspace against the project defaults
 * (and project tombstones) that are about to be replaced. Runs before
 * `workspace.json` changes its `defaultPluginSelections`, so each legacy chat
 * keeps exactly the selection it had and only the new defaults reach it,
 * while chats that are already current keep their own selections untouched. Writes go through the chat
 * state service, the single writer of canonical chat storage; the read-only
 * discovery index keeps scopes without legacy chats from being loaded, and a
 * scope whose index can't be read is loaded in full instead of skipped.
 * Rejects without touching any chat when the global layer can't be read, and
 * after trying every scope when any could not be normalized: once the
 * defaults change, a legacy chat's seeded copies can no longer be told apart
 * from its own picks, so the caller must keep the old defaults.
 */
export async function normalizeWorkspaceChatsForInheritedPluginDefaults(
  workspaceId: string,
  previousDefaults: ChatTabPluginSelections | undefined,
  previousProjectTombstones?: PluginSelectionTombstones,
): Promise<void> {
  const root = getWorkspaceDir(workspaceId);
  const global = await readInheritedGlobalLayer();
  const inherited: LegacyInheritedLayers = {
    ...(global ? { global } : {}),
    ...(previousProjectTombstones
      ? { projectTombstones: previousProjectTombstones }
      : {}),
  };
  // Lazy import breaks the workspace-persistence/chat-state projection cycle
  // (same pattern as chat-tabs-reader.ts).
  const { getChatStateService } =
    await import('../services/chat-state-service');
  let failedScopes = 0;
  for (const scopeId of await chatStorageScopeIds(root)) {
    try {
      const index = await readChatStorageDiscoveryIndex(root, scopeId).catch(
        (): null => null,
      );
      if (index && !index.tabs.some(needsNormalization)) continue;
      await inMcpRefRewritePhase('normalization', () =>
        getChatStateService().updateCompatibilityTabs(
          {
            projectId: workspaceId,
            worktreeId: worktreeIdForStorageKey(workspaceId, scopeId),
          },
          (tabsFile) =>
            normalizeTabsFile(tabsFile, previousDefaults, inherited),
        ),
      );
    } catch (error) {
      failedScopes += 1;
      logMainProcessWarn(
        '[inherited-plugin-defaults] chat normalization failed',
        { workspaceId, scopeId, error },
      );
    }
  }
  if (failedScopes > 0)
    throw new Error(
      `Could not normalize ${failedScopes} chat scope${failedScopes === 1 ? '' : 's'} of workspace ${workspaceId}`,
    );
}

/**
 * The chat step of an "All projects" fill (CAN-7661), before it saves `next`:
 * pins every older chat of the project, archived ones too, against the
 * `previous` config, then keeps the accounts of each chat that made its own
 * choice for one of `serverKeys`. Rejects if any chat can't be saved, and the
 * caller must then leave the project as it is.
 */
export async function keepWorkspaceMcpServerChoices(
  workspaceId: string,
  previous: WorkspaceConfigFile,
  next: WorkspaceConfigFile,
  serverKeys: readonly string[],
): Promise<void> {
  const global = await readInheritedGlobalLayer();
  const { getChatStateService } =
    await import('../services/chat-state-service');
  for (const scopeId of await chatStorageScopeIds(
    getWorkspaceDir(workspaceId),
  )) {
    const chats = await readIndexedChats(workspaceId, scopeId).catch(
      (): null => null,
    );
    if (chats && !chats.some((tab) => mayNeedFillChange(tab, serverKeys)))
      continue;
    const worktreeId = worktreeIdForStorageKey(workspaceId, scopeId);
    await getChatStateService().updateChatsMetadata(
      { projectId: workspaceId, worktreeId },
      (tab) => {
        const pinned = normalizeTabForInheritedPluginDefaults(
          tab,
          previous.defaultPluginSelections,
          {
            global,
            projectTombstones: previous.disabledGlobalPluginSelections,
          },
        );
        const chat = pinned ?? tab;
        return (
          keepTabMcpServerChoices(chat, previous, next, global, serverKeys) ??
          pinned
        );
      },
    );
  }
}

/**
 * A project's own default server refs, each with the connection an "All
 * projects" fill put it there for (CAN-7661): what a chat ran under, recorded
 * for when it comes back.
 */
export function mcpServersBefore(
  config: Pick<
    WorkspaceConfigFile,
    'defaultPluginSelections' | 'mcpScopeFills'
  >,
): ArchivedProjectMcpServer[] {
  const fills = Object.values(config.mcpScopeFills ?? {});
  return (config.defaultPluginSelections?.mcpServerRefs ?? []).flatMap(
    (ref) => {
      if (ref.owner !== undefined) return [];
      const connectionId = fills
        .map((byServer) => byServer[ref.serverId])
        .find((fill) => fill && isFilledMcpRef(ref, ref.serverId, fill))
        ?.filled?.connectionId;
      return [
        {
          serverId: ref.serverId,
          configId: ref.configId,
          ...(connectionId ? { connectionId } : {}),
        },
      ];
    },
  );
}

/** {@link mcpServersBefore} of the stored project; undefined if unreadable. */
export async function readMcpServersBefore(
  projectId: string,
): Promise<ArchivedProjectMcpServer[] | undefined> {
  const read = await readWorkspaceConfigDetailed(projectId).catch(
    (): null => null,
  );
  return read && read.authority !== 'unreadable'
    ? mcpServersBefore(read.config)
    : undefined;
}

/**
 * Saves chats that come back to a project (CAN-7661): restored with an
 * archive, branched or forked, or resumed from an older archive. `save` gets
 * `keep`, which gives a chat that made its own choice for a connector exactly
 * the accounts it ran with under `before`, never one an "All projects" fill
 * put in the project since. Without `before` (older archives) that is the
 * defaults less their filled refs, which may turn off an account the chat ran
 * but never adds one.
 *
 * The project's manifest queue is held until `save` ends, so no fill lands
 * in between; a fill after it pins these chats like any other. Everything
 * else is read before the queue, and `save` runs as a lock-free step: taking
 * the index, a manifest or an archive lock inside it throws instead of
 * waiting on this queue. An unreadable manifest refuses, before anything is
 * saved.
 */
export async function saveReturningChats<T>(
  projectId: string,
  before: readonly ArchivedProjectMcpServer[] | undefined,
  save: (keep: (tab: PersistedChatTab) => PersistedChatTab) => Promise<T>,
): Promise<T> {
  // Read before the queue; an unreadable layer fails only where a fill needs it.
  const global = readInheritedGlobalLayer().then(
    (layer) => ({ layer }),
    (error: unknown) => ({ error }),
  );
  return getWorkspaceManifestRepository().serialize(projectId, async () => {
    const { authority, config } = await readWorkspaceConfigDetailed(projectId);
    if (authority === 'unreadable') throw new WorkspaceConfigUnreadableError();
    const defaults = config.defaultPluginSelections?.mcpServerRefs ?? [];
    // The servers whose account a fill put in the project, by server.
    const filled = new Map<
      string,
      { configId: string; connectionId: string }
    >();
    for (const byServer of Object.values(config.mcpScopeFills ?? {}))
      for (const [serverKey, fill] of Object.entries(byServer))
        if (
          fill.filled &&
          defaults.some((ref) => isFilledMcpRef(ref, serverKey, fill))
        )
          filled.set(serverKey, fill.filled);
    let keep = (tab: PersistedChatTab): PersistedChatTab => tab;
    if (filled.size > 0) {
      // A recorded ref the same configuration now names for another
      // connection was another account.
      const ran = before
        ? before.filter(({ serverId, configId, connectionId }) => {
            const now = filled.get(serverId);
            return !(
              connectionId !== undefined &&
              now?.configId === configId &&
              now.connectionId !== connectionId
            );
          })
        : mcpServersBefore(config).filter(
            ({ connectionId }) => connectionId === undefined,
          );
      const previous: WorkspaceConfigFile = {
        ...config,
        defaultPluginSelections: {
          ...(config.defaultPluginSelections ?? {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          }),
          mcpServerRefs: ran.map(({ serverId, configId }) => ({
            serverId,
            configId,
          })),
        },
      };
      const read = await global;
      if ('error' in read) throw read.error;
      const serverKeys = Array.from(filled.keys());
      // A chat older than live defaults inherits none of them.
      keep = (tab): PersistedChatTab =>
        needsNormalization(tab)
          ? tab
          : (keepTabMcpServerChoices(
              tab,
              previous,
              config,
              read.layer,
              serverKeys,
            ) ?? tab);
    }
    return outsideStorageAdmission(() =>
      outsideW5CommitScope(() =>
        withinW5LockFreeStep(
          'chats that come back are saved under the manifest lock',
          () => save(keep),
        ),
      ),
    );
  });
}
