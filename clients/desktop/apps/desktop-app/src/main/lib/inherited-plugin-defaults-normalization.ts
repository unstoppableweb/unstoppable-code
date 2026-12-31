import type {
  ArchivedProjectMcpServer,
  ChatTabPluginSelections,
  PersistedChatTab,
  PluginSelectionTombstones,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import {
  rewriteSavedChatSelections,
  wireSelections,
  wireTombstones,
} from '../plugins/saved-chat-selections';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import {
  CoreChatBundleMcpChoicesSchema,
  isFilledMcpRef,
  type CoreChatBundleMcpChoices,
} from '@canopy/protocol/canopy-core';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
import {
  keepReturningChat,
  normalizePluginSelectionTombstones,
  type McpChoiceKeepInputs,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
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

export async function normalizeWorkspaceChatsForInheritedPluginDefaults(
  workspaceId: string,
  previousDefaults: ChatTabPluginSelections | undefined,
  previousProjectTombstones?: PluginSelectionTombstones,
): Promise<void> {
  const global = await readInheritedGlobalLayer();
  const { failedScopes } = await inMcpRefRewritePhase('normalization', () =>
    rewriteSavedChatSelections(workspaceId, {
      kind: 'pinInheritedDefaults',
      previous: {
        defaultPluginSelections: wireSelections(previousDefaults),
        disabledGlobalPluginSelections: wireTombstones(
          previousProjectTombstones,
        ),
      },
      global: wireSelections(global),
    }),
  );
  if (failedScopes > 0)
    throw new Error(
      `Could not normalize ${failedScopes} chat scope${failedScopes === 1 ? '' : 's'} of workspace ${workspaceId}`,
    );
}

export async function keepWorkspaceMcpServerChoices(
  workspaceId: string,
  previous: WorkspaceConfigFile,
  next: WorkspaceConfigFile,
  serverKeys: readonly string[],
): Promise<void> {
  const global = await readInheritedGlobalLayer();
  if (serverKeys.length === 0) return;
  const { failedScopes } = await rewriteSavedChatSelections(workspaceId, {
    kind: 'keepMcpServerChoices',
    choices: {
      serverKeys: [...serverKeys],
      previous: {
        defaultPluginSelections: wireSelections(
          previous.defaultPluginSelections,
        ),
        disabledGlobalPluginSelections: wireTombstones(
          previous.disabledGlobalPluginSelections,
        ),
      },
      next: {
        defaultPluginSelections: wireSelections(next.defaultPluginSelections),
        connectorScope: connectorScopeForOwnership({
          authority: 'ok',
          owner: next.owner,
        }),
      },
      global: wireSelections(global),
    },
  });
  if (failedScopes > 0)
    throw new Error(
      `Could not keep the server choices of ${failedScopes} chat scope${failedScopes === 1 ? '' : 's'} of workspace ${workspaceId}`,
    );
}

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

export async function saveReturningChats<T>(
  projectId: string,
  before: readonly ArchivedProjectMcpServer[] | undefined,
  save: (keep: (tab: PersistedChatTab) => PersistedChatTab) => Promise<T>,
): Promise<T> {
  return saveReturningChatsWithChoices(projectId, before, (choices) =>
    save(
      choices
        ? keepReturningChat(choices)
        : (tab: PersistedChatTab): PersistedChatTab => tab,
    ),
  );
}

export async function saveReturningChatsWithChoices<T>(
  projectId: string,
  before: readonly ArchivedProjectMcpServer[] | undefined,
  save: (choices: McpChoiceKeepInputs | undefined) => Promise<T>,
): Promise<T> {
  return withReturningChatChoices(projectId, (choicesFor) =>
    save(choicesFor(before)),
  );
}

export function bundleMcpChoices(
  choices: McpChoiceKeepInputs | undefined,
): CoreChatBundleMcpChoices | undefined {
  if (!choices) return undefined;
  const selections = (
    value: ChatTabPluginSelections | undefined,
  ): ChatTabPluginSelections | undefined =>
    value === undefined ? undefined : normalizePluginSelections(value);
  return CoreChatBundleMcpChoicesSchema.parse({
    serverKeys: [...choices.serverKeys],
    previous: {
      defaultPluginSelections: selections(
        choices.previous.defaultPluginSelections,
      ),
      disabledGlobalPluginSelections:
        normalizePluginSelectionTombstones(
          choices.previous.disabledGlobalPluginSelections,
        ) ?? undefined,
    },
    next: {
      defaultPluginSelections: selections(choices.next.defaultPluginSelections),
      connectorScope: choices.connectorScope,
    },
    global: selections(choices.global),
  });
}

export async function saveReturningChatsWithDualChoices<T>(
  projectId: string,
  before: readonly ArchivedProjectMcpServer[] | undefined,
  save: (choices: {
    readonly unified: McpChoiceKeepInputs | undefined;
    readonly legacy: McpChoiceKeepInputs | undefined;
  }) => Promise<T>,
): Promise<T> {
  return withReturningChatChoices(projectId, (choicesFor) =>
    save({ unified: choicesFor(before), legacy: choicesFor(undefined) }),
  );
}

type ReturningChatChoices = (
  before: readonly ArchivedProjectMcpServer[] | undefined,
) => McpChoiceKeepInputs | undefined;

async function withReturningChatChoices<T>(
  projectId: string,
  save: (choicesFor: ReturningChatChoices) => Promise<T>,
): Promise<T> {
  const global = readInheritedGlobalLayer().then(
    (layer) => ({ layer }),
    (error: unknown) => ({ error }),
  );
  return getWorkspaceManifestRepository().serialize(projectId, async () => {
    const { authority, config } = await readWorkspaceConfigDetailed(projectId);
    if (authority === 'unreadable') throw new WorkspaceConfigUnreadableError();
    const defaults = config.defaultPluginSelections?.mcpServerRefs ?? [];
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
    const read = filled.size > 0 ? await global : undefined;
    if (read && 'error' in read) throw read.error;
    const choicesFor: ReturningChatChoices = (before) => {
      if (!read) return undefined;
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
      return {
        serverKeys: Array.from(filled.keys()),
        previous: {
          defaultPluginSelections: previous.defaultPluginSelections,
          disabledGlobalPluginSelections:
            previous.disabledGlobalPluginSelections,
        },
        next: { defaultPluginSelections: config.defaultPluginSelections },
        connectorScope: connectorScopeForOwnership({
          authority: 'ok',
          owner: config.owner,
        }),
        global: read.layer,
      };
    };
    return outsideStorageAdmission(() =>
      outsideW5CommitScope(() =>
        withinW5LockFreeStep(
          'chats that come back are saved under the manifest lock',
          () => save(choicesFor),
        ),
      ),
    );
  });
}
