import { randomUUID } from 'node:crypto';
import type {
  CanopyHandlerContext,
  RuntimeInstructionGuard,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  CATALOG_READ_SELECTION_PEER_GRANT,
  CatalogSelectionUnavailableError,
  createCatalogReadSelectionHost,
  createCatalogReadSelectionModule,
  type CatalogCollectionMembers,
  type CatalogPluginFacts,
  type CatalogReadSelectionPorts,
  type CatalogSelectionPolicy,
  type CatalogSnapshotSources,
} from '@canopy/core-runtime/node/catalog/catalog-read-selection-host';
import type { CoreCatalogHost } from '@canopy/core-runtime/node/catalog/host';
import type { CollectionStore } from '@canopy/core-runtime/node/catalog/collection-store';
import { readDaemonMcpServersIndex } from '@canopy/core-runtime/node/catalog/plugin-read-storage';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5ReceiptStore } from '@canopy/core-runtime/node/w5/keyed-operation';
import { createW5DaemonMetadataBinding } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { createW5HostedWorktreeSettingsModule } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import {
  CoreWorkspacePluginsUpdateResultSchema,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  pluginEntryId,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { RemoteControlPluginCatalogCollection } from '@canopy/protocol/remote-control/shell';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
// CAN-9911 T05, Ruling 00:27: this file is the daemon's ONLY importer of
// these three desktop-shared modules (oxlint exception, pinned by the
// daemon-desktop-shared-closure golden). Remove when the selection merge
// rules move to core-runtime (CAN-9911 follow-up).
import {
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
  effectiveChatPluginSelections,
  hasLegacyAccountMcpRefs,
  normalizeAccountMcpSelectionRefs,
  normalizeAccountMcpTombstoneRefs,
  pluginSelectionsEqual,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
import {
  isOrganizationSkillSourceId,
  withOnlyAllowedOrganizationRefs,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { readCoworkWorkspaceId } from './chat-host-fork';
import {
  desktopSharedPluginSelectionsNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import type { DaemonPreferenceDocument } from './preferences';

/*
 * CAN-9911 T05: core.catalog.snapshot.get, .selection.get and
 * .selection.update on core-daemon. The snapshot and selection bodies are
 * core-runtime's (catalog-read-selection-host), shared with Electron main.
 * The daemon reads preferences through its own document (whose commit event
 * is the session invalidation main applies), workspace defaults through its
 * W5 host, and chat tabs through its chat repository where the daemon owns
 * chats; while Electron main still owns them (the default ownership table),
 * main answers a read-only projection of the worktree's tabs in the same
 * owner request.
 *
 * What only Electron main can read comes from ONE interim owner request,
 * `owner.catalog.mainFacts` (Rulings 00:16, 00:29): skill rows (until
 * #12549), account MCP rows, account connections and the organization layer
 * (until CAN-6997), and plugin rows with harness facts (until plugin-resolver
 * member discovery and the bundled-plugin overlay move to core-runtime).
 * Without main, or without any piece, the whole operation is `unavailable`:
 * no partial snapshot, no fallback read. The facts are data only; the daemon
 * resolves, reads and runs no path from them.
 *
 * The Collection rows come from the daemon's own store, kept to the ids
 * main's resource context allows in the same answer; the installed-item
 * policy is the daemon's (#13239) plus the plugins Codex disabled, from that
 * same answer.
 */

/** The selection merge rules: desktop-shared's, as Electron main runs them. */
const DAEMON_CATALOG_SELECTION_POLICY: CatalogSelectionPolicy = {
  normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
  chatSurfaceUsesGlobalPluginDefaults,
  chatInheritsProjectDefaults,
  connectorScopeForOwnership,
  effectiveChatPluginSelections,
  withOnlyAllowedOrganizationRefs,
  isOrganizationSkillSourceId,
  pluginSelectionsEqual,
};

const OWNER_SCOPE = 'core:catalog';
const MAIN_FACTS = 'owner.catalog.mainFacts';
/** As long as main's account list waits, with room for the plugin facts read. */
const DEFAULT_FACTS_DEADLINE_MS = 15_000;

type MainFactsRequest = Extract<
  WorkerPipelineOwnerRequest,
  { action: typeof MAIN_FACTS }
>;
type MainFacts = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'catalog.mainFacts' }
>;

export interface DaemonCatalogSelectionOptions {
  readonly dataRoot: string;
  /** The daemon's one owner subscription (`worker.pipeline.hostRequests`). */
  readonly owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly preferences: Pick<
    DaemonPreferenceDocument,
    'readTyped' | 'updateTyped'
  >;
  readonly operations: OperationServicePort;
  /** The W5 host's plain view, as the hosted settings modules take it. */
  readonly w5: {
    readonly host: W5CommitLogHostPort;
    readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
    readonly pathFlavor: 'posix' | 'win32';
    readonly guard?: RuntimeInstructionGuard;
  };
  /**
   * The chat host's repository where the daemon owns chats; undefined while
   * it isn't serving, which refuses the read. Absent while Electron main
   * owns chats: main's read-only projection of the tabs is read instead.
   */
  readonly chats?: () => ChatStateV2Repository | undefined;
  /**
   * The Collection store's daemon owner (T02/T04); absent, every snapshot
   * is `unavailable`.
   */
  readonly collections?: DaemonCatalogCollections;
  /**
   * The installed-item policy's daemon owner (#13239), with the plugins
   * Codex disabled added; absent, every snapshot is `unavailable`.
   */
  readonly installedItemPolicy?: (
    codexDisabledPluginRefs: readonly CodexDisabledPluginRef[],
  ) => Promise<{
    isDisabled(ref: InstalledItemRef): boolean;
  }>;
  readonly factsDeadlineMs?: number;
  readonly warn?: (message: string, details: unknown) => void;
  /**
   * The plugin lookup and cloud publish behind `core.catalog.entry.publish`
   * for a plugin without a package (CAN-9911 S-E3a), with active Cloud
   * custody; absent, the publish is declined.
   */
  readonly pluginPublish?: Required<
    Pick<CoreCatalogHost, 'findPlugin' | 'publishPlugin'>
  >;
}

type CodexDisabledPluginRef = {
  readonly marketplaceId: string;
  readonly pluginName: string;
};

/** The listed Collections and one Collection's members, from the daemon's store. */
export interface DaemonCatalogCollections {
  readIndex(): Promise<readonly RemoteControlPluginCatalogCollection[]>;
  readMembers(id: string): Promise<CatalogCollectionMembers | null>;
}

/** The snapshot's view of the daemon's one Collection store; a config it can't read throws. */
export function daemonCatalogCollections(
  store: Pick<CollectionStore, 'readIndex' | 'readConfig'>,
): DaemonCatalogCollections {
  return {
    readIndex: async () =>
      (await store.readIndex('listed')).index.collections.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        skillCount: row.skillCount,
        pluginCount: row.pluginCount,
        mcpServerCount: row.mcpServerCount,
      })),
    readMembers: async (id) => {
      // Only a missing file goes through legacy recovery, as main reads it.
      let { read } = await store.readConfig(id, false);
      if (read.status === 'missing')
        ({ read } = await store.readConfig(id, true));
      if (read.status === 'missing') return null;
      if (read.status === 'failed') throw unavailable();
      const { skills, plugins, mcpServers } = read.collection;
      return { skills, plugins, mcpServers };
    },
  };
}

const unavailable = (cause?: unknown): CatalogSelectionUnavailableError =>
  new CatalogSelectionUnavailableError(cause);

/** The Codex-disabled plugins of the main answer each snapshot's sources came from. */
const codexDisabledBySources = new WeakMap<
  CatalogSnapshotSources,
  readonly CodexDisabledPluginRef[]
>();

/** One `owner.catalog.mainFacts` round trip; anything but a full answer throws. */
async function raiseMainFacts(
  options: DaemonCatalogSelectionOptions,
  request: Omit<MainFactsRequest, 'action'>,
): Promise<MainFacts> {
  const { owner } = options;
  if (
    !owner.ownerSubscribed() ||
    !owner.broker.servesOwner(
      MAIN_FACTS,
      WORKER_PIPELINE_OWNER_SERVED_REVISIONS[MAIN_FACTS],
    )
  )
    throw unavailable();
  const deadlineMs = options.factsDeadlineMs ?? DEFAULT_FACTS_DEADLINE_MS;
  let settlement;
  try {
    settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request: { action: MAIN_FACTS, ...request },
      },
      AbortSignal.timeout(deadlineMs),
    );
  } catch (error) {
    // A lost owner subscription (PipelineHostUnavailableError), a timeout
    // or a cancel: the read is refused, never answered without main.
    throw unavailable(error);
  }
  const result = settlement.result;
  if (result.status !== 'owner' || result.value.kind !== 'catalog.mainFacts')
    throw unavailable();
  const facts = result.value;
  // Every piece asked for must be in the answer.
  if (
    (request.snapshot &&
      (facts.snapshot === undefined ||
        !Array.isArray(facts.snapshot.allowedCollectionIds) ||
        !Array.isArray(facts.snapshot.codexDisabledPluginRefs))) ||
    (request.accountConnections && facts.accountConnections === undefined) ||
    (request.organization !== null && facts.organization === undefined) ||
    (request.chatTabs != null && !Array.isArray(facts.chatTabs))
  )
    throw unavailable();
  return facts;
}

/** The account's MCP connections for legacy `account:` refs; null when main can't read them. */
async function accountConnections(
  options: DaemonCatalogSelectionOptions,
): Promise<NonNullable<MainFacts['accountConnections']> | null> {
  return (
    (
      await raiseMainFacts(options, {
        snapshot: false,
        accountConnections: true,
        organization: null,
      })
    ).accountConnections ?? null
  );
}

/** A legacy `account:` ref the account names maps; one it doesn't stays, as main does. */
async function withAccountSelections(
  options: DaemonCatalogSelectionOptions,
  value: ChatTabPluginSelections,
): Promise<ChatTabPluginSelections> {
  if (!hasLegacyAccountMcpRefs(value)) return value;
  const connections = await accountConnections(options);
  return connections
    ? normalizeAccountMcpSelectionRefs(value, connections).selections
    : value;
}

/** The daemon's ports over its own owners and main's facts. */
function daemonPorts(
  options: DaemonCatalogSelectionOptions,
): CatalogReadSelectionPorts {
  const binding = createW5DaemonMetadataBinding({
    host: options.w5.host,
    pathFlavor: options.w5.pathFlavor,
    normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
    ...(options.w5.getReceiptStore && {
      getReceiptStore: options.w5.getReceiptStore,
    }),
  });
  // The same guarded `core.workspace.plugins.update` the daemon serves, for
  // a workspace selection; its own peer-marker check applies to the caller.
  const pluginsUpdate = createW5HostedWorktreeSettingsModule({
    normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
    host: options.w5.host,
    ...(options.w5.getReceiptStore && {
      getReceiptStore: options.w5.getReceiptStore,
    }),
    pathFlavor: options.w5.pathFlavor,
    ...(options.w5.guard && { guard: options.w5.guard }),
  }).handlers.instructions['core.workspace.plugins.update'];
  return {
    policy: DAEMON_CATALOG_SELECTION_POLICY,
    readSnapshotSources: async (): Promise<CatalogSnapshotSources> => {
      const { collections } = options;
      if (!collections || !options.installedItemPolicy) throw unavailable();
      const [facts, device, collectionRows] = await Promise.all([
        raiseMainFacts(options, {
          snapshot: true,
          accountConnections: false,
          organization: null,
        }),
        readDaemonMcpServersIndex(options.dataRoot),
        collections.readIndex(),
      ]);
      const snapshot = facts.snapshot;
      if (!snapshot) throw unavailable();
      // Only the Collections main's resource context allows: never the
      // store's whole list.
      const allowed = new Set(snapshot.allowedCollectionIds);
      const pluginFacts = new Map<string, CatalogPluginFacts>();
      for (const plugin of snapshot.plugins)
        if (plugin.facts) pluginFacts.set(pluginEntryId(plugin), plugin.facts);
      const sources: CatalogSnapshotSources = {
        skills: snapshot.skills,
        plugins: snapshot.plugins,
        pluginFacts,
        mcpServers: [
          ...device.rows,
          ...snapshot.accountMcpServers.map((server) => ({
            ...server,
            description: '',
            transport: 'http' as const,
          })),
        ],
        collections: collectionRows.filter(({ id }) => allowed.has(id)),
      };
      codexDisabledBySources.set(sources, snapshot.codexDisabledPluginRefs);
      return sources;
    },
    readCollection: async (id) => {
      if (!options.collections) throw unavailable();
      return options.collections.readMembers(id);
    },
    readInstalledItemPolicy: async (sources) => {
      const codexDisabled = codexDisabledBySources.get(sources);
      if (!options.installedItemPolicy || !codexDisabled) throw unavailable();
      return options.installedItemPolicy(codexDisabled);
    },
    readPreferences: () => options.preferences.readTyped(),
    updatePreferences: (updater) => options.preferences.updateTyped(updater),
    // The preferences commit event is the session invalidation: Electron
    // main applies a daemon's commit of the global defaults as any other
    // client's (bumps its plugin defaults revision and broadcasts).
    afterGlobalSelectionChanged: () => Promise.resolve(),
    readWorkspaceConfig: async (workspaceId) => {
      const detail =
        desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(
          await binding.readManifest(workspaceId),
        );
      if (detail.authority !== 'ok') return detail;
      const { config } = detail;
      // Legacy `account:` refs read as main reads them (withAccountMcpRefs).
      if (
        !hasLegacyAccountMcpRefs(config.defaultPluginSelections) &&
        !hasLegacyAccountMcpRefs(config.disabledGlobalPluginSelections)
      )
        return detail;
      const connections = await accountConnections(options);
      if (!connections) return detail;
      return {
        ...detail,
        config: {
          ...config,
          ...(config.defaultPluginSelections && {
            defaultPluginSelections: normalizeAccountMcpSelectionRefs(
              config.defaultPluginSelections,
              connections,
            ).selections,
          }),
          disabledGlobalPluginSelections: normalizeAccountMcpTombstoneRefs(
            config.disabledGlobalPluginSelections,
            connections,
          ),
        },
      };
    },
    readWorkspaceRevision: async (workspaceId) =>
      (
        await binding.store.readRevisions([{ kind: 'workspace', workspaceId }])
      )[0]?.revision ?? 0,
    readChatTabs: async (workspaceId, worktreeId) => {
      const repository = options.chats?.();
      if (options.chats && !repository) throw unavailable();
      if (repository) {
        await assertDerivedChatStorageConfined(options.dataRoot, {
          workspaceId,
          worktreeId,
        });
        return (
          await repository.getState({ projectId: workspaceId, worktreeId })
        ).tabsFile;
      }
      // Main owns chats: its read-only projection, or the read is refused.
      // The daemon touches no chat file here; main's own tabs read checks
      // the scope (validateWorktreeChatScope).
      const { chatTabs } = await raiseMainFacts(options, {
        snapshot: false,
        accountConnections: false,
        organization: null,
        chatTabs: { workspaceId, worktreeId },
      });
      return { tabs: chatTabs ?? [] };
    },
    normalizeAccountSelections: (value) =>
      withAccountSelections(options, value),
    normalizeAccountTombstones: async (value) => {
      if (!hasLegacyAccountMcpRefs(value)) return value;
      const connections = await accountConnections(options);
      return connections
        ? normalizeAccountMcpTombstoneRefs(value, connections)
        : value;
    },
    // No catch: a layer main can't read refuses the read (Ruling 00:16).
    readOrganizationLayer: async (workspaceId, connectorScope) =>
      (
        await raiseMainFacts(options, {
          snapshot: false,
          accountConnections: false,
          organization: { workspaceId, connectorScope },
        })
      ).organization ?? undefined,
    dispatchWorkspacePluginsUpdate: async (params, caller) => {
      const context: CanopyHandlerContext = {
        requestId: randomUUID(),
        // The selection's own caller, unchanged: no grant is added here.
        caller,
        metadata: { idempotencyKey: params._meta.idempotencyKey },
        signal: AbortSignal.timeout(60_000),
      };
      return CoreWorkspacePluginsUpdateResultSchema.parse(
        await pluginsUpdate?.(params, context),
      );
    },
    ...(options.warn && { warn: options.warn }),
  };
}

/** The workspace a chat's layers read: a legacy chat project's cowork workspace, as main. */
async function chatLayerWorkspaceId(
  dataRoot: string,
  scope: { workspaceId: string; worktreeId: string },
): Promise<string> {
  return readCoworkWorkspaceId(
    dataRoot,
    scope.workspaceId === STANDALONE_CHAT_PROJECT_ID
      ? scope.worktreeId
      : scope.workspaceId,
  );
}

/** `core.catalog.snapshot.get`, `.selection.get` and `.selection.update` (CAN-9911 T05). */
export function createDaemonCatalogSelection(
  options: DaemonCatalogSelectionOptions,
): RuntimeModule {
  return createCatalogReadSelectionModule({
    host: createCatalogReadSelectionHost(daemonPorts(options), (scope) =>
      chatLayerWorkspaceId(options.dataRoot, scope),
    ),
    operations: options.operations,
    // Only the launching desktop's proven peer, which routes these for every
    // caller Electron main admits; other same-user sessions are refused.
    requiredGrant: CATALOG_READ_SELECTION_PEER_GRANT,
    ...(options.pluginPublish && { pluginPublish: options.pluginPublish }),
  });
}

export { CATALOG_READ_SELECTION_PEER_GRANT };
