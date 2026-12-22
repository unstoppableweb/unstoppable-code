import { randomUUID } from 'node:crypto';
import type { OrganizationWorkspaceReader } from './organization-layer';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeInstructionGuard,
  type RuntimeModule,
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
import {
  readCatalogChatSelectionLayers,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog/host';
import type { CoreInvocableInventoryHost } from '@canopy/core-runtime/node/catalog/invocable-inventory-handlers';
import {
  createWorktreeSlashCommandsReader,
  projectSlashCommandDiscovery,
} from '@canopy/core-runtime/node/worktree/worktree-slash-commands';
import type { CollectionStore } from '@canopy/core-runtime/node/catalog/collection-store';
import { readDaemonMcpServersIndex } from '@canopy/core-runtime/node/catalog/plugin-read-storage';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5ReceiptStore } from '@canopy/core-runtime/node/w5/keyed-operation';
import { createW5DaemonMetadataBinding } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import type { W5AccountMcpRefs } from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import { createW5HostedWorktreeSettingsModule } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import {
  CoreWorkspacePluginsUpdateResultSchema,
  canopyJsonValueSchemaWithin,
  type CanopyJsonValue,
  type WorkerPipelineCatalogComposerChat,
  workerPipelineOwnerRequestRevision,
  pluginEntryId,
  type CatalogPluginCodexCompatPrepareParams,
  type CatalogPluginCodexCompatResult,
  type CoreCatalogInvocableInventoryErrorCode,
  type InvocableInventoryEnableRef,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import {
  REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES,
  type RemoteControlPluginCatalogCollection,
} from '@canopy/protocol/remote-control/shell';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { PersistedChatTab } from './chat-host-ports';
// CAN-9911 T05, Ruling 00:27: this file is the daemon's ONLY importer of
// these three desktop-shared modules (oxlint exception, pinned by the
// daemon-desktop-shared-closure golden). Remove when the selection merge
// rules move to core-runtime (CAN-9911 follow-up).
import {
  INHERITED_PLUGIN_DEFAULTS_VERSION,
  accountMcpConnectionForRef,
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
  effectiveChatPluginSelections,
  hasLegacyAccountMcpRefs,
  normalizeAccountMcpSelectionRefs,
  normalizeAccountMcpTombstoneRefs,
  normalizePluginSelectionTombstones,
  pluginSelectionsEqual,
  splitChosenChatPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
// CAN-6995 (ruling 2a-2): the CAN-7661 returning-chat rewrite, for the daemon
// bundle import (chat-host-bundle.ts), from the same allowed module.
export {
  keepReturningChat,
  type McpChoiceKeepInputs,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  organizationIdOfSkillSource,
  organizationLayerSelections,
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
// CAN-9911 chatList: the composer menu merge rules, as Electron main ran them.
import {
  appendEnableRef,
  buildSlashInventoryCommands,
  inventoryRowNeedsResolution,
  type SlashInventoryCommand,
} from '@canopy/desktop-shared/lib/slash-invocable-inventory';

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
  readonly attachAdvisorDiscovery?: (
    read: (signal: AbortSignal) => Promise<{
      discovery: NonNullable<MainFacts['advisorDiscovery']>;
      sources: CatalogSnapshotSources;
    }>,
  ) => void;
  readonly attachChatList?: (
    list: InvocableChatList,
    resolve: InvocableChatResolve,
  ) => void;
  /** Hands provider environment discovery the same chat selection layers (CAN-9912). */
  readonly attachDiscoverySelections?: (
    resolve: DaemonDiscoverySelections,
  ) => void;
  readonly prepareCodexCompat?: (
    params: CatalogPluginCodexCompatPrepareParams,
    context: CanopyHandlerContext,
  ) => Promise<CatalogPluginCodexCompatResult>;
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
  signal?: AbortSignal,
): Promise<MainFacts> {
  const { owner } = options;
  if (
    !owner.ownerSubscribed() ||
    !owner.broker.servesOwner(
      MAIN_FACTS,
      workerPipelineOwnerRequestRevision({ action: MAIN_FACTS, ...request }) ?? 1, // prettier-ignore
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
      AbortSignal.any([AbortSignal.timeout(deadlineMs), ...(signal ? [signal] : [])]), // prettier-ignore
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
    (request.chatTabs != null && !Array.isArray(facts.chatTabs)) ||
    (request.invocableChat && facts.invocableChat === undefined) ||
    (request.invocableSkillRefs && !Array.isArray(facts.excludedSkillKeys))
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

/**
 * CAN-10590: the W5 plugins and Cowork saves' legacy account refs, mapped
 * with main's rule (`normalizeAccountMcpSelectionRefs`) over one read of the
 * daemon's own account list. Here because this file is the daemon's only
 * importer of effective-plugin-selections.
 */
export function daemonAccountMcpRefs(
  readList: (
    accountId: string,
  ) => Promise<Parameters<typeof normalizeAccountMcpSelectionRefs>[1] | null>,
): W5AccountMcpRefs {
  return {
    async load(accountId) {
      const connections = await readList(accountId);
      if (connections === null) return null;
      return {
        mapRefs: (refs) =>
          normalizeAccountMcpSelectionRefs(
            {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [],
              mcpServerRefs: [...refs],
            },
            connections,
          ).selections.mcpServerRefs ?? [],
      };
    },
  };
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
  const readSources = async (
    signal?: AbortSignal,
  ): Promise<{
    sources: CatalogSnapshotSources;
    discovery: MainFacts['advisorDiscovery'];
  }> => {
    const { collections } = options;
    if (!collections || !options.installedItemPolicy) throw unavailable();
    const [facts, device, collectionRows] = await Promise.all([
      raiseMainFacts(
        options,
        {
          snapshot: true,
          accountConnections: false,
          organization: null,
          ...(signal && { advisorDiscovery: true as const }),
        },
        signal,
      ),
      // An unusable device index refuses the snapshot, never lists none.
      readDaemonMcpServersIndex(options.dataRoot).catch(
        (error: unknown): never => {
          throw unavailable(error);
        },
      ),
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
    const deviceIds = new Set(device.serverIds);
    const sources: CatalogSnapshotSources = {
      skills: snapshot.skills,
      plugins: snapshot.plugins,
      pluginFacts,
      mcpServers: [
        ...device.rows,
        ...snapshot.accountMcpServers
          .filter((server) => !signal || !deviceIds.has(server.serverId))
          .map((server) => ({
            ...server,
            description: '',
            transport: 'http' as const,
          })),
      ],
      collections: collectionRows.filter(({ id }) => allowed.has(id)),
    };
    codexDisabledBySources.set(sources, snapshot.codexDisabledPluginRefs);
    return { sources, discovery: facts.advisorDiscovery };
  };
  options.attachAdvisorDiscovery?.(async (signal) => {
    const { sources, discovery } = await readSources(signal);
    if (!discovery) throw unavailable();
    return { sources, discovery };
  });
  return {
    policy: DAEMON_CATALOG_SELECTION_POLICY,
    readSnapshotSources: async () => (await readSources()).sources,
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
  options.attachChatList?.(
    createDaemonInvocableChatList(options),
    createDaemonInvocableChatResolve(options),
  );
  options.attachDiscoverySelections?.(createDaemonDiscoverySelections(options));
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

export type InvocableChatList = NonNullable<
  CoreInvocableInventoryHost['listForChat']
>;
type ChatOption = Awaited<ReturnType<InvocableChatList>>['commands'][number];
type Discovery = NonNullable<MainFacts['invocableChat']>['discovery'];

const chatListRefusal = (kind: 'not_found' | 'invalid_argument', code: CoreCatalogInvocableInventoryErrorCode, message: string): CanopyOperationError => new CanopyOperationError({ kind, code, message, retry: { kind: 'never' } }); // prettier-ignore

/** A local skill source names a host folder; it never crosses the wire. */
const portableCategory = (label: string | undefined): string | undefined =>
  label && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(label) ? label : undefined;

/** One inventory-backed menu row as the Remote Control editor lists it. */
function inventoryOption(command: SlashInventoryCommand): ChatOption {
  const entry = command.inventoryEntry;
  const category = portableCategory(command.category);
  const pluginName =
    entry?.enableRef.kind === 'plugin'
      ? entry.enableRef.pluginName.trim()
      : undefined;
  const memberName = pluginName
    ? entry?.sourceName?.trim() ||
      command.name.slice(command.name.indexOf(':') + 1).trim()
    : undefined;
  return {
    name: command.name,
    ...(pluginName ? { pluginName } : {}),
    ...(memberName ? { memberName } : {}),
    ...(command.displayName !== undefined
      ? { displayName: command.displayName }
      : {}),
    description: command.description,
    insertText: command.insertText,
    ...(category ? { category } : {}),
    section: command.section === 'available' ? 'available' : 'discovered',
    ...(entry ? { entryId: entry.id } : {}),
    ...(inventoryRowNeedsResolution(command)
      ? { requiresResolution: true }
      : {}),
  };
}

/**
 * `core.catalog.invocableInventory.chatList` (CAN-9911): one chat's composer
 * `/` menu, as Electron main's editor service assembled it. Main answers only
 * what it alone reads, read-only: the chat tab while it owns chats (with an
 * Agent's selections merged after its context check), the derived providers,
 * the Mod forecast, Codex's disabled plugins and its skill authorization. The
 * chat's plugin overlay, the inventory, Collections, worktree discovery and
 * the menu merge run here.
 */
type ChatTarget = {
  scope: { workspaceId: string; worktreeId: string };
  chatId: string;
  providerType?: string;
};
type ChatTab = NonNullable<MainFacts['chatTabs']>[number];

/** JSON-safe data of a composer field, as the facts request carries it. */
const composerJson = (value: unknown): CanopyJsonValue | undefined => {
  if (value === undefined) return undefined;
  const parsed = composerJsonSchema.safeParse(
    JSON.parse(JSON.stringify(value)),
  );
  if (!parsed.success) throw unavailable();
  return parsed.data;
};
const composerJsonSchema = canopyJsonValueSchemaWithin(262_144);

/**
 * CAN-6995 (sec S5): only the composer fields main's facts read, never the
 * whole tab (its drafts, input delivery text and turn history stay here),
 * with whether the chat started in place of its transcript.
 */
function composerChatRow(
  tab: PersistedChatTab,
): WorkerPipelineCatalogComposerChat {
  const pluginSelections = composerJson(tab.pluginSelections);
  const tombstones = composerJson(tab.disabledGlobalPluginSelections);
  // sec S5: the discovery's provider and skipped Mods only.
  const discovery = tab.discovery && {
    ...(tab.discovery.providerType !== undefined && {
      providerType: tab.discovery.providerType,
    }),
    ...(tab.discovery.skippedMods !== undefined && {
      skippedMods: tab.discovery.skippedMods.map(({ pluginId, reason }) => ({
        pluginId,
        reason,
      })),
    }),
  };
  return {
    id: tab.id,
    ...(tab.kind !== undefined && { kind: tab.kind }),
    ...(tab.model !== undefined && { model: tab.model }),
    ...(tab.providerType !== undefined && { providerType: tab.providerType }),
    ...(tab.executionHarness !== undefined && {
      executionHarness: tab.executionHarness,
    }),
    started:
      Boolean(tab.sdkSessionId) ||
      (tab.transcript?.messageCount ?? tab.messages.length) > 0,
    ...(tab.selectedRepoId !== undefined && {
      selectedRepoId: tab.selectedRepoId,
    }),
    ...(pluginSelections !== undefined && { pluginSelections }),
    ...(tombstones !== undefined && {
      disabledGlobalPluginSelections: tombstones,
    }),
    ...(typeof tab.inheritedPluginDefaultsVersion === 'number' && {
      inheritedPluginDefaultsVersion: tab.inheritedPluginDefaultsVersion,
    }),
    ...(discovery && { discovery }),
  };
}

/**
 * CAN-6995: one chat's tab row from the daemon's own chat host where the
 * compiled rows hand chats here; null while Electron main owns them, and
 * main's read answers. A host that owns chats but isn't serving refuses
 * (sec m1): main builds no chat state then, so it is never asked.
 */
async function ownedChatTab(
  options: DaemonCatalogSelectionOptions,
  scope: { workspaceId: string; worktreeId: string },
  chatId: string,
): Promise<PersistedChatTab | undefined | null> {
  if (!options.chats) return null;
  const repository = options.chats();
  if (!repository) throw unavailable();
  await assertDerivedChatStorageConfined(options.dataRoot, scope);
  const { tabsFile } = await repository.getState({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
  });
  return tabsFile.tabs.find(
    (tab) => tab.id === chatId && (tab.kind ?? 'chat') === 'chat',
  );
}

/** Main's read-only projection of one tab (core-catalog-host.ts `chatTabs`). */
function catalogChatTab(tab: PersistedChatTab): ChatTab {
  const tombstones = normalizePluginSelectionTombstones(
    tab.disabledGlobalPluginSelections,
  );
  const selections =
    tab.pluginSelections &&
    desktopSharedPluginSelectionsNormalizer(tab.pluginSelections);
  return {
    id: tab.id,
    ...(selections && {
      pluginSelections: {
        collectionIds: selections.collectionIds,
        skillRefs: selections.skillRefs,
        pluginRefs: selections.pluginRefs,
        ...(selections.mcpServerRefs && {
          mcpServerRefs: selections.mcpServerRefs,
        }),
        ...(selections.mcpHttpAuthPreferences && {
          mcpHttpAuthPreferences: selections.mcpHttpAuthPreferences,
        }),
        ...(selections.unresolvedCapabilities && {
          unresolvedCapabilities: selections.unresolvedCapabilities,
        }),
      },
    }),
    ...(tombstones && { disabledGlobalPluginSelections: tombstones }),
    ...(typeof tab.inheritedPluginDefaultsVersion === 'number' && {
      inheritedPluginDefaultsVersion: tab.inheritedPluginDefaultsVersion,
    }),
  };
}

/** The daemon-owned tab's discovered commands in place of main's (sec S5). */
function withOwnDiscovery(
  answered: NonNullable<MainFacts['invocableChat']>,
  owned: PersistedChatTab,
): NonNullable<MainFacts['invocableChat']> {
  const { discovery: mainDiscovery, ...rest } = answered;
  void mainDiscovery;
  return owned.discovery
    ? { ...rest, discovery: projectSlashCommandDiscovery(owned.discovery) }
    : rest;
}

async function readInvocableChat(
  options: DaemonCatalogSelectionOptions,
  { scope, chatId, providerType }: ChatTarget,
  enableRef?: InvocableInventoryEnableRef,
): Promise<{
  chat: NonNullable<MainFacts['invocableChat']>;
  tab: ChatTab;
  row?: WorkerPipelineCatalogComposerChat;
}> {
  const owned = await ownedChatTab(options, scope, chatId);
  if (owned === undefined)
    throw chatListRefusal(
      'not_found',
      'core.catalog.invocableInventory.chatNotFound',
      'The chat was not found.',
    );
  // Only the composer fields main's facts read (sec S5).
  const row = owned ? composerChatRow(owned) : undefined;
  const facts = await raiseMainFacts(options, {
    snapshot: false,
    accountConnections: false,
    organization: null,
    ...(owned === null && { chatTabs: scope }),
    invocableChat: {
      ...scope,
      chatId,
      ...(enableRef && { enableRef }),
      ...(row !== undefined && { tab: row }),
    },
  });
  // Where the daemon owns the chat, the composer's discovered commands come
  // from its own tab only, as main projected them (sec S5: they never
  // cross), and none when that tab has none: main's answer is discarded.
  const answered = facts.invocableChat;
  const chat = owned && answered ? withOwnDiscovery(answered, owned) : answered;
  const tab = owned
    ? catalogChatTab(owned)
    : facts.chatTabs?.find(({ id }) => id === chatId);
  if (!chat || !tab)
    throw chatListRefusal(
      'not_found',
      'core.catalog.invocableInventory.chatNotFound',
      'The chat was not found.',
    );
  if (providerType !== undefined && providerType !== chat.provider)
    throw chatListRefusal(
      'invalid_argument',
      'core.catalog.invocableInventory.providerMismatch',
      'providerType does not match the chat.',
    );
  return { chat, tab, ...(row !== undefined && { row }) };
}

async function chatEffectiveSelections(
  options: DaemonCatalogSelectionOptions,
  ports: CatalogReadSelectionPorts,
  { scope, chatId }: ChatTarget,
  tab: ChatTab,
  selections: ChatTab['pluginSelections'],
): Promise<ChatTabPluginSelections> {
  const layerId = await chatLayerWorkspaceId(options.dataRoot, scope);
  const tabs = [{ ...tab, pluginSelections: selections }];
  return (
    await readCatalogChatSelectionLayers(
      { ...ports, readChatTabs: () => Promise.resolve({ tabs }) },
      { ...scope, chatId },
      layerId,
    )
  ).effective;
}

/**
 * The effective selections provider environment discovery resolves for one
 * chat (CAN-9912), by the same layers a chat's turn reads
 * (`readCatalogChatSelectionLayers`): the workspace defaults and global layer
 * the surface takes, the chat's own tombstones and inheritance stamp, and the
 * organization layer and eligibility of the workspace's owner.
 *
 * - `draft`: the Home composer's draft for a chat not created yet, seeded
 *   from the project defaults; a default the draft leaves out is turned off,
 *   as for the chat created from it.
 * - `chat`: an existing chat's tombstones and stamp, read from the chat
 *   store, over the request's own `local`; a chat not stored yet inherits as
 *   a new chat does.
 * - `scope`: a worktree-level discovery naming no chat: a new chat's layers.
 *
 * A layer that can't be read refuses the discovery (fail closed), never
 * resolves without it.
 */
export type DaemonDiscoverySelections = (input: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly mode: 'draft' | 'chat' | 'scope';
  readonly local: ChatTabPluginSelections | undefined;
}) => Promise<ChatTabPluginSelections>;

function createDaemonDiscoverySelections(
  options: DaemonCatalogSelectionOptions,
): DaemonDiscoverySelections {
  const ports = daemonPorts(options);
  const { policy } = ports;
  return async ({ workspaceId, worktreeId, chatId, mode, local }) => {
    const scope = { workspaceId, worktreeId };
    const layerId = await chatLayerWorkspaceId(options.dataRoot, scope);
    const newChat = {
      id: chatId,
      ...(local && { pluginSelections: local }),
      inheritedPluginDefaultsVersion: INHERITED_PLUGIN_DEFAULTS_VERSION,
    };
    let tab: CatalogSelectionChatTabInput = newChat;
    if (
      mode === 'draft' &&
      policy.chatSurfaceUsesGlobalPluginDefaults(workspaceId)
    ) {
      const workspace = await ports.readWorkspaceConfig(layerId);
      if (workspace.authority === 'unreadable') throw unavailable();
      const projectDefaults = policy.normalizePluginSelections(
        workspace.config.defaultPluginSelections,
      );
      tab = {
        ...newChat,
        disabledGlobalPluginSelections: splitChosenChatPluginSelections({
          chosen: policy.normalizePluginSelections(local),
          projectDefaults,
        }).tombstones,
      };
    } else if (
      mode === 'chat' &&
      policy.chatSurfaceUsesGlobalPluginDefaults(workspaceId)
    ) {
      // Tombstones and the stamp only act on inherited layers: an app
      // surface takes none, so its chat file is not read (as main's overlay
      // skipped it).
      let stored: { tabs: readonly CatalogSelectionChatTabInput[] };
      try {
        stored = await ports.readChatTabs(workspaceId, worktreeId);
      } catch (error) {
        throw unavailable(error);
      }
      const persisted = stored.tabs.find(({ id }) => id === chatId);
      if (persisted) {
        tab = {
          id: chatId,
          ...(local && { pluginSelections: local }),
          ...(persisted.disabledGlobalPluginSelections && {
            disabledGlobalPluginSelections:
              persisted.disabledGlobalPluginSelections,
          }),
          ...(persisted.inheritedPluginDefaultsVersion !== undefined && {
            inheritedPluginDefaultsVersion:
              persisted.inheritedPluginDefaultsVersion,
          }),
        };
      }
    }
    return (
      await readCatalogChatSelectionLayers(
        { ...ports, readChatTabs: () => Promise.resolve({ tabs: [tab] }) },
        { ...scope, chatId },
        layerId,
      )
    ).effective;
  };
}

type CatalogSelectionChatTabInput = Awaited<
  ReturnType<CatalogReadSelectionPorts['readChatTabs']>
>['tabs'][number];

export type InvocableChatResolve = NonNullable<
  CoreInvocableInventoryHost['resolveForChat']
>;

/** `core.catalog.invocableInventory.chatResolve` (CAN-9911): one row's text and enabling selections. */
function createDaemonInvocableChatResolve(
  options: DaemonCatalogSelectionOptions,
): InvocableChatResolve {
  const ports = daemonPorts(options);
  return async (params, { load, resolve, context }) => {
    const first = await readInvocableChat(options, params);
    const { extraDisabledPluginRefs } = first.chat;
    const inventory = await load({
      providerType: first.chat.provider,
      ...(extraDisabledPluginRefs.length > 0 && { extraDisabledPluginRefs }),
    });
    const entry = inventory.entries.find(({ id }) => id === params.entryId);
    if (!entry)
      throw chatListRefusal(
        'not_found',
        'core.catalog.invocableInventory.itemUnavailable',
        'The selected item is no longer available.',
      );
    const ref = entry.enableRef;
    if (entry.requiresCodexCompatPrepare && ref.kind === 'plugin') {
      try {
        if (!options.prepareCodexCompat) throw unavailable();
        const { marketplaceId, pluginName } = ref;
        // The daemon's own prepare, in process or on its worker thread; it
        // never hands the build back to main (CAN-9911).
        const prepared = await options.prepareCodexCompat(
          { marketplaceId, pluginName, _meta: { idempotencyKey: randomUUID() } }, // prettier-ignore
          context,
        );
        if (!prepared.success) throw unavailable(prepared.error);
      } catch (cause) {
        throw new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.catalog.invocableInventory.prepareFailed',
            message: 'Could not enable the selected item.',
            retry: { kind: 'never' },
          },
          { cause },
        );
      }
    }
    // One snapshot after preparation: a provider names items by their place.
    const { chat, tab, row } = await readInvocableChat(options, params, ref);
    const effective = await chatEffectiveSelections(options, ports, params, tab, chat.localSelections); // prettier-ignore
    const withRow = appendEnableRef(effective, ref);
    const enables =
      withRow.skillRefs.length !== effective.skillRefs.length ||
      withRow.pluginRefs.length !== effective.pluginRefs.length;
    const selections = enables
      ? await chatEffectiveSelections(options, ports, params, tab, chat.enabledLocalSelections) // prettier-ignore
      : effective;
    const { invocableResolve } = await raiseMainFacts(options, {
      snapshot: false,
      accountConnections: false,
      organization: null,
      invocableResolve: {
        ...params.scope,
        chatId: params.chatId,
        providerType: chat.provider,
        entry,
        selections,
        ...(row !== undefined && { tab: row }),
      },
    });
    if (!invocableResolve) throw unavailable();
    const { insertText, invocationKey } = await resolve(invocableResolve);
    if (!enables) return { insertText, invocationKey };
    const current = tab.pluginSelections ?? {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
    };
    return {
      insertText,
      invocationKey,
      enable: {
        pluginSelections: appendEnableRef(current, ref),
        expectedPluginSelections: current,
      },
    };
  };
}

function createDaemonInvocableChatList(
  options: DaemonCatalogSelectionOptions,
): InvocableChatList {
  const ports = daemonPorts(options);
  const readWorktreeDiscovery = createWorktreeSlashCommandsReader(options);
  return async (params, load) => {
    const { scope } = params;
    const { chat, tab } = await readInvocableChat(options, params);
    const inventory = await load({
      providerType: chat.provider,
      ...(chat.extraDisabledPluginRefs.length > 0 && {
        extraDisabledPluginRefs: chat.extraDisabledPluginRefs,
      }),
    });
    // One ref per skill, whichever providers list it.
    const skillRefs = [
      ...new Map(
        inventory.entries.flatMap(({ enableRef }) =>
          enableRef.kind === 'skill'
            ? [[`${enableRef.sourceId}/${enableRef.skillName}`, { sourceId: enableRef.sourceId, skillName: enableRef.skillName }] as const] // prettier-ignore
            : [],
        ),
      ).values(),
    ];
    const [excluded, layers, worktree] = await Promise.all([
      skillRefs.length === 0
        ? undefined
        : raiseMainFacts(options, {
            snapshot: false,
            accountConnections: false,
            organization: null,
            invocableSkillRefs: skillRefs,
          }).then((facts) => new Set(facts.excludedSkillKeys)),
      chatEffectiveSelections(
        options,
        ports,
        params,
        tab,
        chat.localSelections,
      ),
      params.readWorktreeDiscovery
        ? readWorktreeDiscovery(scope).catch(() => undefined)
        : undefined,
    ]);
    const effective = layers;
    const members = await Promise.all(
      effective.collectionIds.map(async (id) =>
        options.collections?.readMembers(id).catch(() => null),
      ),
    );
    const matches = (discovery: Discovery): boolean =>
      discovery?.discovered === true &&
      (!chat.discoveryProviderType ||
        (discovery.providerType ?? 'claude') === chat.discoveryProviderType);
    const discovered =
      ((matches(chat.discovery) ? chat.discovery : matches(worktree) ? worktree : undefined)?.commands ?? []) // prettier-ignore
        .filter(({ name }) => name.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name));
    const lists = buildSlashInventoryCommands({
      entries: inventory.entries.filter(
        ({ enableRef }) =>
          enableRef.kind !== 'skill' ||
          !excluded?.has(`${enableRef.sourceId}/${enableRef.skillName}`),
      ),
      discoveredCommands: discovered.map((command) => ({
        description: '',
        ...command,
      })),
      selections: effective,
      collectionRefs: {
        skillRefs: members.flatMap((member) => member?.skills ?? []),
        pluginRefs: members.flatMap((member) => member?.plugins ?? []),
      },
      isDiscovering: false,
    });
    const commands: ChatOption[] = [
      ...discovered.map(
        (command): ChatOption => ({ ...command, section: 'discovered' }),
      ),
      ...lists.promotedInventoryCommands.map(inventoryOption),
      ...lists.availableInventoryCommands.map(inventoryOption),
    ];
    type Result = Awaited<ReturnType<InvocableChatList>>;
    const result = (
      rows: ChatOption[],
      truncated: boolean,
      notice: boolean,
    ): Result => ({
      commands: rows,
      stale: inventory.stale,
      rebuilding: inventory.rebuilding,
      ...(inventory.builtAt && { builtAt: inventory.builtAt }),
      ...(truncated && { truncated: true as const }),
      ...(notice && chat.skippedMods && { skippedMods: chat.skippedMods }),
    });
    const fits = (value: unknown): boolean =>
      Buffer.byteLength(JSON.stringify(value), 'utf8') <=
      REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES;
    // The forecast is a notice: over budget it goes first, never a menu row.
    for (const candidate of [
      result(commands, false, true),
      result(commands, false, false),
    ])
      if (fits(candidate)) return candidate;
    let low = 0;
    let high = commands.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(result(commands.slice(0, mid), true, false))) low = mid;
      else high = mid - 1;
    }
    return result(commands.slice(0, low), true, false);
  };
}

export { CATALOG_READ_SELECTION_PEER_GRANT };
export { accountMcpConnectionForRef, organizationIdOfSkillSource };

// Use the same W5 manifest and selection rules for installed status as a new chat.
// Scope is checked again after admission so an ownership change drops the row.
export function createOrganizationWorkspaceReader(
  w5: DaemonCatalogSelectionOptions['w5'],
  accountRefs: W5AccountMcpRefs | undefined,
): OrganizationWorkspaceReader {
  const binding = createW5DaemonMetadataBinding({
    host: w5.host,
    pathFlavor: w5.pathFlavor,
    normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
    ...(w5.getReceiptStore && { getReceiptStore: w5.getReceiptStore }),
  });
  return async (workspaceId) => {
    const detail =
      desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(
        await binding.readManifest(workspaceId),
      );
    const { config } = detail;
    const scope = connectorScopeForOwnership(
      detail.ownerMalformed
        ? { authority: 'unreadable' }
        : detail.authority === 'ok'
          ? { authority: 'ok', owner: config.owner }
          : { authority: detail.authority },
    );
    return {
      scope,
      async overlay(global, snapshot, accountId) {
        const defaults = desktopSharedPluginSelectionsNormalizer(
          config.defaultPluginSelections,
        );
        const tombstones = config.disabledGlobalPluginSelections;
        const mapper =
          accountId &&
          (hasLegacyAccountMcpRefs(defaults) ||
            hasLegacyAccountMcpRefs(tombstones))
            ? await accountRefs?.load(accountId)
            : null;
        const layer = snapshot && organizationLayerSelections(snapshot);
        const allowed =
          layer && snapshot
            ? {
                organizationId: snapshot.scope.organizationId,
                selections: layer,
              }
            : undefined;
        const selections = effectiveChatPluginSelections({
          local: desktopSharedPluginSelectionsNormalizer(undefined),
          global,
          connectorScope: scope,
          projectDefaults:
            mapper && defaults.mcpServerRefs
              ? {
                  ...defaults,
                  mcpServerRefs: mapper.mapRefs(defaults.mcpServerRefs),
                }
              : defaults,
          projectTombstones:
            mapper && tombstones?.mcpServerRefs
              ? {
                  ...tombstones,
                  mcpServerRefs: mapper.mapRefs(tombstones.mcpServerRefs),
                }
              : tombstones,
          organization: layer,
          allowedOrganizationItems: allowed,
        });
        return { selections, ...(allowed && { allowed }) };
      },
    };
  };
}
