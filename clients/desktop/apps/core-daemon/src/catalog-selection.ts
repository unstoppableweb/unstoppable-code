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
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
export {
  effectiveChatPluginSelections,
  keepReturningChat,
  pluginSelectionsEqual,
  keepTabMcpServerChoices,
  unionPluginSelections,
  type McpChoiceKeepInputs,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  organizationIdOfSkillSource,
  organizationLayerSelections,
  isOrganizationSkillSourceId,
  withOnlyAllowedOrganizationRefs,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { chatStorageRefusalError } from './chat-storage-refusals';
import { readCoworkWorkspaceId } from './chat-host-fork';
import {
  desktopSharedPluginSelectionsNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import type { SavedChatSelectionRules } from '@canopy/core-runtime/node/catalog/installed-items/saved-chat-selections';
import type { DaemonPreferenceDocument } from './preferences';
import {
  appendEnableRef,
  buildSlashInventoryCommands,
  inventoryRowNeedsResolution,
  type SlashInventoryCommand,
} from '@canopy/desktop-shared/lib/slash-invocable-inventory';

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
  readonly owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly preferences: Pick<
    DaemonPreferenceDocument,
    'readTyped' | 'updateTyped'
  >;
  readonly operations: OperationServicePort;
  readonly w5: {
    readonly host: W5CommitLogHostPort;
    readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
    readonly pathFlavor: 'posix' | 'win32';
    readonly guard?: RuntimeInstructionGuard;
  };
  readonly chats?: () => ChatStateV2Repository | undefined;
  readonly collections?: DaemonCatalogCollections;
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
  readonly attachDiscoverySelections?: (
    resolve: DaemonDiscoverySelections,
  ) => void;
  readonly prepareCodexCompat?: (
    params: CatalogPluginCodexCompatPrepareParams,
    context: CanopyHandlerContext,
  ) => Promise<CatalogPluginCodexCompatResult>;
  readonly factsDeadlineMs?: number;
  readonly warn?: (message: string, details: unknown) => void;
  readonly pluginPublish?: Required<
    Pick<CoreCatalogHost, 'findPlugin' | 'publishPlugin'>
  >;
}

type CodexDisabledPluginRef = {
  readonly marketplaceId: string;
  readonly pluginName: string;
};

export interface DaemonCatalogCollections {
  readIndex(): Promise<readonly RemoteControlPluginCatalogCollection[]>;
  readMembers(id: string): Promise<CatalogCollectionMembers | null>;
}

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

const codexDisabledBySources = new WeakMap<
  CatalogSnapshotSources,
  readonly CodexDisabledPluginRef[]
>();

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
    throw unavailable(error);
  }
  const result = settlement.result;
  if (result.status !== 'owner' || result.value.kind !== 'catalog.mainFacts')
    throw unavailable();
  const facts = result.value;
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
      readDaemonMcpServersIndex(options.dataRoot).catch(
        (error: unknown): never => {
          throw unavailable(error);
        },
      ),
      collections.readIndex(),
    ]);
    const snapshot = facts.snapshot;
    if (!snapshot) throw unavailable();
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
    afterGlobalSelectionChanged: () => Promise.resolve(),
    readWorkspaceConfig: async (workspaceId) => {
      const detail =
        desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(
          await binding.readManifest(workspaceId),
        );
      if (detail.authority !== 'ok') return detail;
      const { config } = detail;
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
          await repository.getState(
            { projectId: workspaceId, worktreeId },
            {},
            { initializeIfMissing: false },
          )
        ).tabsFile;
      }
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

export async function chatLayerWorkspaceId(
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

const portableCategory = (label: string | undefined): string | undefined =>
  label && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(label) ? label : undefined;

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

type ChatTarget = {
  scope: { workspaceId: string; worktreeId: string };
  chatId: string;
  providerType?: string;
};
type ChatTab = NonNullable<MainFacts['chatTabs']>[number];

const composerJson = (value: unknown): CanopyJsonValue | undefined => {
  if (value === undefined) return undefined;
  const parsed = composerJsonSchema.safeParse(
    JSON.parse(JSON.stringify(value)),
  );
  if (!parsed.success) throw unavailable();
  return parsed.data;
};
const composerJsonSchema = canopyJsonValueSchemaWithin(262_144);

function composerChatRow(
  tab: PersistedChatTab,
): WorkerPipelineCatalogComposerChat {
  const pluginSelections = composerJson(tab.pluginSelections);
  const tombstones = composerJson(tab.disabledGlobalPluginSelections);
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

async function ownedChatTab(
  options: DaemonCatalogSelectionOptions,
  scope: { workspaceId: string; worktreeId: string },
  chatId: string,
): Promise<PersistedChatTab | undefined | null> {
  if (!options.chats) return null;
  const repository = options.chats();
  if (!repository) throw unavailable();
  try {
    await assertDerivedChatStorageConfined(options.dataRoot, scope);
    const { tabsFile } = await repository.getState(
      { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
      {},
      { initializeIfMissing: false },
    );
    return tabsFile.tabs.find(
      (tab) => tab.id === chatId && (tab.kind ?? 'chat') === 'chat',
    );
  } catch (error) {
    throw chatStorageRefusalError(error) ?? error;
  }
}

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
    const discovered = (
      (matches(chat.discovery)
        ? chat.discovery
        : matches(worktree)
          ? worktree
          : undefined
      )?.commands ?? []
    )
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
      ...discovered.map((command): ChatOption => ({
        ...command,
        section: 'discovered',
      })),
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
export {
  accountMcpConnectionForRef,
  isOrganizationSkillSourceId,
  organizationIdOfSkillSource,
};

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

export const DAEMON_SAVED_CHAT_SELECTION_RULES: SavedChatSelectionRules = {
  version: INHERITED_PLUGIN_DEFAULTS_VERSION,
  normalize: desktopSharedPluginSelectionsNormalizer,
  normalizeTombstones: normalizePluginSelectionTombstones,
  union: unionPluginSelections,
  subtract: subtractPluginSelections,
  equal: pluginSelectionsEqual,
  effective: effectiveChatPluginSelections,
};
