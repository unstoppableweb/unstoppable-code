import { createHash } from 'node:crypto';
import {
  CatalogEntrySchema,
  CoreWorkspacePluginsUpdateParamsSchema,
  catalogSelectionRefsOf,
  collectionEntryId,
  mcpServerEntryId,
  pluginEntryId,
  selectionEntryIds,
  skillEntryId,
  type CanopyCallerDescriptor,
  type CatalogEntry,
  type CoreWorkspacePluginsUpdateParams,
  type CoreWorkspacePluginsUpdateResult,
  CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { RemoteControlPluginCatalogMcpServer } from '@canopy/protocol/remote-control/shell';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { OperationServicePort } from '../operations/service';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import { normalizePluginSelectionTombstones } from '../workspace/plugin-selection-tombstones';
import {
  CatalogHostRefusedError,
  CatalogSelectionNotFoundError,
  CatalogSelectionUnavailableError,
  boundedCatalogPluginHarnesses,
  catalogContentRevision,
  clipCatalogText,
  installedCatalogRefs,
  readCatalogChatSelectionLayers,
  type CatalogChatSelectionPorts,
  type CatalogHostRefusal,
  type CatalogSelectionPolicy,
  type CatalogSelectionPreferences,
  type CatalogSelectionRead,
  type CatalogSelectionScope,
  type CatalogSnapshotRead,
  type CatalogSnapshotSources,
  type CoreCatalogHost,
} from './host';
import { createCoreCatalogHandlers } from './handlers';
import { CatalogMutationRuns } from './mutation-runs';

/*
 * The catalog snapshot and selection reads and writes (CAN-4123), over ports,
 * for core-daemon (CAN-9911 T05). The selection merge rules arrive as
 * `CatalogSelectionPolicy`: today the desktop-shared functions, which
 * core-runtime does not import; the daemon reaches them through its one named
 * exception (Ruling 00:27).
 */

export interface CatalogCollectionMembers {
  skills: { sourceId: string; skillName: string }[];
  plugins: { marketplaceId: string; pluginName: string }[];
  mcpServers?: { serverId: string; configId: string }[];
}

export interface CatalogReadSelectionPorts<
  P extends CatalogSelectionPreferences = CatalogSelectionPreferences,
> extends CatalogChatSelectionPorts<P> {
  readSnapshotSources(): Promise<CatalogSnapshotSources>;
  readCollection(id: string): Promise<CatalogCollectionMembers | null>;
  /** The policy for one snapshot, given the sources that snapshot read. */
  readInstalledItemPolicy(sources: CatalogSnapshotSources): Promise<{
    isDisabled(ref: InstalledItemRef): boolean;
  }>;
  updatePreferences(
    updater: (latest: P) => Partial<P> | null,
  ): Promise<{ previous: P; next: P }>;
  /** Tells sessions the global defaults changed; a failure is only logged. */
  afterGlobalSelectionChanged(next: P): Promise<void>;
  /** `core.workspace.plugins.update` for the selection's caller, under the host's grant rule. */
  dispatchWorkspacePluginsUpdate?(
    params: CoreWorkspacePluginsUpdateParams,
    caller: CanopyCallerDescriptor,
  ): Promise<CoreWorkspacePluginsUpdateResult>;
  warn?(message: string, details: unknown): void;
}

const MEMBER_NAME_MAX = 512;

const labels = (
  name: string,
  description: string,
): Pick<CatalogEntry, 'name' | 'description'> => ({
  name: clipCatalogText(name, CatalogEntrySchema.shape.name.maxLength),
  description: clipCatalogText(
    description,
    CatalogEntrySchema.shape.description.maxLength,
  ),
});

const sourceLabel = (label: string): Pick<CatalogEntry, 'sourceLabel'> => ({
  sourceLabel: clipCatalogText(label, CatalogEntrySchema.shape.name.maxLength),
});

/** The entry's selection ref, when every part fits the schema. */
function selectionRef<T extends Record<string, string>>(
  ref: T,
): { selectionRef: T } | Record<string, never> {
  return Object.values(ref).every(
    (part) => part.length >= 1 && part.length <= 512,
  )
    ? { selectionRef: ref }
    : {};
}

function mcpAvailability(
  server: RemoteControlPluginCatalogMcpServer,
  disabled: boolean,
): CatalogEntry['availability'] {
  if (disabled || server.connectionEnabled === false) return 'disabled';
  if (
    server.connectionState === 'reauth_required' ||
    server.connectionState === 'not_connected'
  )
    return 'auth_required';
  return 'available';
}

function globalRead(
  policy: CatalogSelectionPolicy,
  preferences: CatalogSelectionPreferences,
): CatalogSelectionRead {
  const refs = catalogSelectionRefsOf(
    policy.normalizePluginSelections(preferences.globalPluginSelections),
  );
  return {
    revision: catalogContentRevision(refs),
    selections: refs,
    tombstones: null,
  };
}

/** Workspace defaults without the legacy bundle ids `core.workspace.plugins.update` does not take. */
function withoutBundleIds({
  bundleIds,
  ...selections
}: ChatTabPluginSelections): Omit<ChatTabPluginSelections, 'bundleIds'> {
  void bundleIds;
  return selections;
}

/** W5 keys are at most 512 characters; a longer namespaced key is hashed. */
const W5_IDEMPOTENCY_KEY_MAX = 512;

function boundedWorkspaceKey(key: string): string {
  return key.length <= W5_IDEMPOTENCY_KEY_MAX
    ? key
    : `catalog-selection:sha256:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
}

const WORKSPACE_REFUSALS: Readonly<Record<string, CatalogHostRefusal>> = {
  'core.workspace.revisionConflict': 'workspace-revision-conflict',
  'core.workspace.notFound': 'workspace-not-found',
  'core.workspace.configurationUnavailable': 'workspace-unavailable',
  'core.workspace.idempotencyKeyReused': 'workspace-key-reused',
  'core.workspace.requestInProgress': 'workspace-in-progress',
  'core.workspace.recoveryRequired': 'workspace-recovery-required',
  'core.workspace.outcomeExpired': 'workspace-outcome-expired',
};

export type CatalogReadSelectionHost = Pick<
  CoreCatalogHost,
  | 'snapshot'
  | 'readSelection'
  | 'replaceGlobalSelection'
  | 'replaceWorkspaceSelection'
>;

/**
 * The snapshot and the global, workspace and chat selections over `ports`.
 * `layerIdOf` names the workspace a chat's layers read (Electron main folds
 * worktree-scoped plugin defaults into one id).
 */
export function createCatalogReadSelectionHost<
  P extends CatalogSelectionPreferences,
>(
  ports: CatalogReadSelectionPorts<P>,
  layerIdOf: (scope: {
    workspaceId: string;
    worktreeId: string;
  }) => string | Promise<string> = (scope) => scope.workspaceId,
): CatalogReadSelectionHost {
  const { policy } = ports;

  const readWorkspace = async (
    workspaceId: string,
  ): Promise<CatalogSelectionRead> => {
    let revision: number;
    try {
      revision = await ports.readWorkspaceRevision(workspaceId);
    } catch (error) {
      throw new CatalogSelectionUnavailableError(error);
    }
    const workspace = await ports.readWorkspaceConfig(workspaceId);
    if (workspace.authority === 'unreadable')
      throw new CatalogSelectionUnavailableError();
    if (workspace.authority === 'absent')
      throw new CatalogSelectionNotFoundError();
    return {
      revision,
      selections: catalogSelectionRefsOf(
        policy.normalizePluginSelections(
          workspace.config.defaultPluginSelections,
        ),
      ),
      tombstones: catalogSelectionRefsOf(
        normalizePluginSelectionTombstones(
          workspace.config.disabledGlobalPluginSelections,
        ) ?? {},
      ),
    };
  };

  const snapshot = async (): Promise<CatalogSnapshotRead> => {
    const sources = await ports.readSnapshotSources();
    const policyRead = await ports.readInstalledItemPolicy(sources);
    const at = new Date().toISOString();
    const stamp = { revision: 0, createdAt: at, updatedAt: at };
    const collections = await Promise.all(
      (sources.collections ?? []).map(async (collection) => ({
        collection,
        members: await ports.readCollection(collection.id),
      })),
    );
    const entries: CatalogEntry[] = [
      ...sources.skills.map(
        (skill): CatalogEntry => ({
          entryId: skillEntryId(skill),
          kind: 'skill',
          ...labels(skill.name, skill.description),
          ...sourceLabel(skill.source),
          source: skill.builtIn === true ? 'bundled' : 'user',
          content: {
            kind: 'skill',
            entrypoint: null,
            ...selectionRef({
              sourceId: skill.sourceId,
              skillName: skill.skillName,
            }),
          },
          availability: policyRead.isDisabled({
            kind: 'skill',
            sourceId: skill.sourceId,
            skillName: skill.skillName,
          })
            ? 'disabled'
            : 'available',
          ...stamp,
        }),
      ),
      ...sources.plugins.map((plugin): CatalogEntry => {
        const facts = sources.pluginFacts.get(pluginEntryId(plugin));
        return {
          entryId: pluginEntryId(plugin),
          kind: 'plugin',
          ...labels(plugin.name, facts?.description ?? plugin.description),
          ...sourceLabel(plugin.marketplaceName),
          source: 'plugin',
          content: {
            kind: 'plugin',
            manifest: {
              name: plugin.pluginName,
              version: '',
              capabilities: [],
              dependencies: [],
              providerSupport: {
                claude: plugin.claudeSupported,
                codex: plugin.codexSupported,
              },
            },
            ...(facts
              ? { harnesses: boundedCatalogPluginHarnesses(facts.harnesses) }
              : {}),
            ...selectionRef({
              marketplaceId: plugin.marketplaceId,
              pluginName: plugin.pluginName,
            }),
          },
          availability: policyRead.isDisabled({
            kind: 'plugin',
            marketplaceId: plugin.marketplaceId,
            pluginName: plugin.pluginName,
          })
            ? 'disabled'
            : !plugin.claudeSupported && !plugin.codexSupported
              ? 'incompatible'
              : 'available',
          ...stamp,
        };
      }),
      ...sources.mcpServers.map(
        (server): CatalogEntry => ({
          entryId: mcpServerEntryId(server),
          kind: 'mcp_server',
          ...labels(server.serverName, server.description),
          ...sourceLabel(server.serverName),
          source: 'user',
          content: {
            kind: 'mcp_server',
            transport: server.transport === 'command' ? 'stdio' : 'http',
            commandRef: null,
            url: null,
            authIntegrationId: server.connectionId ?? null,
            ...(server.connectionState === undefined
              ? {}
              : { connectionState: server.connectionState }),
            ...(server.enabledTools === undefined
              ? {}
              : { enabledTools: server.enabledTools }),
            ...(server.configName
              ? {
                  configName: clipCatalogText(
                    server.configName,
                    MEMBER_NAME_MAX,
                  ),
                }
              : {}),
            ...selectionRef({
              serverId: server.serverId,
              configId: server.configId,
            }),
          },
          availability: mcpAvailability(
            server,
            policyRead.isDisabled({
              kind: 'mcp-config',
              serverId: server.serverId,
              configId: server.configId,
            }),
          ),
          ...stamp,
        }),
      ),
      ...collections.map(
        ({ collection, members }): CatalogEntry => ({
          entryId: collectionEntryId(collection.id),
          kind: 'collection',
          ...labels(collection.name, collection.description),
          source: 'user',
          content: {
            kind: 'collection',
            entryIds: members
              ? selectionEntryIds({
                  skillRefs: members.skills,
                  pluginRefs: members.plugins,
                  mcpServerRefs: members.mcpServers ?? [],
                })
              : [],
          },
          availability: policyRead.isDisabled({
            kind: 'collection',
            collectionId: collection.id,
          })
            ? 'disabled'
            : members === null
              ? 'missing'
              : 'available',
          ...stamp,
        }),
      ),
    ];
    const read: CatalogSnapshotRead = {
      entries,
      refs: installedCatalogRefs(sources),
    };
    if (sources.collections === null) read.unreadableKinds = ['collection'];
    return read;
  };

  return {
    snapshot,
    readSelection: async (scope: CatalogSelectionScope) => {
      if (scope.kind === 'global') {
        const { preferences, authority } = await ports.readPreferences();
        if (authority === 'unreadable')
          throw new CatalogSelectionUnavailableError();
        return globalRead(policy, preferences);
      }
      if (scope.kind === 'workspace') return readWorkspace(scope.workspaceId);
      let layerId: string;
      try {
        layerId = await layerIdOf(scope);
      } catch (error) {
        throw new CatalogSelectionUnavailableError(error);
      }
      return (await readCatalogChatSelectionLayers(ports, scope, layerId)).read;
    },
    replaceGlobalSelection: async (expectedRevision, refs) => {
      let conflict = false;
      let change: { previous: P; next: P };
      try {
        change = await ports.updatePreferences((latest) => {
          conflict = false;
          const current = policy.normalizePluginSelections(
            latest.globalPluginSelections,
          );
          if (
            catalogContentRevision(catalogSelectionRefsOf(current)) !==
            expectedRevision
          ) {
            conflict = true;
            return null;
          }
          // `Partial<P>` from the one field the global selection owns.
          const patch: Partial<P> = {};
          patch.globalPluginSelections = { ...current, ...refs };
          return patch;
        });
      } catch (error) {
        if (
          (typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 'PREFERENCES_RECOVERY_REQUIRED') ||
          isStorageOutcomeUnknownError(error)
        )
          throw new CatalogSelectionUnavailableError(error);
        throw error;
      }
      if (
        !conflict &&
        !policy.pluginSelectionsEqual(
          policy.normalizePluginSelections(
            change.previous.globalPluginSelections,
          ),
          policy.normalizePluginSelections(change.next.globalPluginSelections),
        )
      ) {
        try {
          await ports.afterGlobalSelectionChanged(change.next);
        } catch (error) {
          ports.warn?.(
            '[core-catalog] global plugin defaults changed, but sessions were not notified',
            error,
          );
        }
      }
      return {
        outcome: conflict ? 'conflict' : 'replaced',
        read: globalRead(policy, change.next),
      };
    },
    replaceWorkspaceSelection: async (request) => {
      const current = await ports.readWorkspaceConfig(request.workspaceId);
      if (current.authority === 'absent')
        throw new CatalogHostRefusedError('workspace-not-found');
      if (current.authority === 'unreadable')
        throw new CatalogHostRefusedError('workspace-unavailable');
      const existing = withoutBundleIds(
        policy.normalizePluginSelections(
          current.config.defaultPluginSelections,
        ),
      );
      const parsed = CoreWorkspacePluginsUpdateParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        expectedRevision: request.expectedRevision,
        change: {
          kind: 'setDefaults',
          defaultPluginSelections: { ...existing, ...request.refs },
        },
        _meta: {
          idempotencyKey: boundedWorkspaceKey(request.idempotencyKey),
          // Main's legacy-chat preparation; the guarded write refuses without it.
          pluginDefaultsPreimage: request.pluginDefaultsPreimage,
        },
      });
      if (!parsed.success)
        throw new CatalogHostRefusedError(
          'workspace-unavailable',
          parsed.error,
        );
      if (!ports.dispatchWorkspacePluginsUpdate)
        throw new CatalogHostRefusedError('workspace-unavailable');
      let committed: CoreWorkspacePluginsUpdateResult;
      try {
        // The port applies its host's own grant rule to the caller.
        committed = await ports.dispatchWorkspacePluginsUpdate(
          parsed.data,
          request.caller,
        );
      } catch (error) {
        const code =
          error instanceof CanopyOperationError
            ? error.payload.code
            : undefined;
        const refusal =
          code === undefined ? undefined : WORKSPACE_REFUSALS[code];
        if (refusal) throw new CatalogHostRefusedError(refusal, error);
        throw error;
      }
      const after = await readWorkspace(request.workspaceId);
      // A replayed W5 receipt reports the defaults that request committed.
      return committed.defaultPluginSelections
        ? {
            ...after,
            selections: catalogSelectionRefsOf(
              policy.normalizePluginSelections(
                committed.defaultPluginSelections,
              ),
            ),
          }
        : after;
    },
  };
}

/** The operations a catalog read and selection module serves (CAN-9911 T05). */
export const CATALOG_READ_SELECTION_OPERATIONS = [
  'core.catalog.snapshot.get',
  'core.catalog.selection.get',
  'core.catalog.selection.update',
] as const;

const notServedHere = (): Promise<never> =>
  Promise.reject(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This core does not serve catalog source changes.',
      retry: { kind: 'never' },
    }),
  );

/**
 * `core.catalog.snapshot.get`, `.selection.get` and `.selection.update` over
 * `host`, with selection changes recorded in `operations` (CAN-9911 T05).
 */
export function createCatalogReadSelectionModule(options: {
  host: CatalogReadSelectionHost;
  operations: OperationServicePort;
  /** A grant every caller must also hold; refused `permission_denied` without it. */
  requiredGrant?: CanopyCallerDescriptor['grants'][number];
  /**
   * `core.catalog.entry.publish` for a plugin without a package, its revision
   * checked against this module's snapshot (CAN-9911 S-E3a); absent, the
   * publish is declined.
   */
  pluginPublish?: Required<
    Pick<CoreCatalogHost, 'findPlugin' | 'publishPlugin'>
  >;
}): RuntimeModule {
  const { requiredGrant, pluginPublish } = options;
  const admitted =
    <P, R>(
      handler: (params: P, context: CanopyHandlerContext) => R | Promise<R>,
    ): ((params: P, context: CanopyHandlerContext) => Promise<R>) =>
    async (params, context) => {
      if (
        requiredGrant !== undefined &&
        !context.caller.grants.includes(requiredGrant)
      )
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message:
            "This app connection can't read the catalog here. Restart the background service and try again.",
          retry: { kind: 'never' },
        });
      return handler(params, context);
    };
  const handlers = createCoreCatalogHandlers({
    host: {
      ...options.host,
      listSources: notServedHere,
      addGitSource: notServedHere,
      deleteSource: notServedHere,
      refreshSources: notServedHere,
      findPlugin: notServedHere,
      installPlugin: notServedHere,
      ...pluginPublish,
    },
    // Electron's ledger owner session registers the catalog mutation domain.
    runs: new CatalogMutationRuns({
      operations: options.operations,
      ownerRegistered: true,
    }),
  });
  const publish = handlers.instructions['core.catalog.entry.publish'];
  return defineRuntimeModule({
    name: 'core.catalog.read-selection',
    plane: 'core',
    definitions: {
      queries: {
        'core.catalog.snapshot.get':
          CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.snapshot.get'],
        'core.catalog.selection.get':
          CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.selection.get'],
      },
      instructions: {
        'core.catalog.selection.update':
          CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'],
        'core.catalog.entry.publish':
          CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS[
            'core.catalog.entry.publish'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.catalog.snapshot.get': admitted(
          handlers.queries['core.catalog.snapshot.get'],
        ),
        'core.catalog.selection.get': admitted(
          handlers.queries['core.catalog.selection.get'],
        ),
      },
      instructions: {
        'core.catalog.selection.update': admitted(
          handlers.instructions['core.catalog.selection.update'],
        ),
        'core.catalog.entry.publish': admitted(
          (params: Parameters<typeof publish>[0], context) => {
            // Without a publish host, and for a skill, a plugin with a
            // package or a collection (Electron main's), declined before the
            // run records the key.
            if (
              !pluginPublish ||
              params.kind !== 'plugin' ||
              params.package !== undefined
            )
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message:
                  'This entry cannot be published to the cloud from here.',
                retry: { kind: 'never' },
              });
            return publish(params, context);
          },
        ),
      },
      streams: {},
    },
  });
}

export {
  CATALOG_READ_SELECTION_PEER_GRANT,
  CatalogSelectionUnavailableError,
  type CatalogPluginFacts,
  type CatalogSelectionPolicy,
  type CatalogSnapshotSources,
} from './host';
