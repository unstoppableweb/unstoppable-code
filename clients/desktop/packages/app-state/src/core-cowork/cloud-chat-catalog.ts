import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  CORE_CHAT_INSTRUCTION_DEFINITIONS,
  CatalogSelectionGetResultSchema,
  CatalogSnapshotGetResultSchema,
  CoreChatLifecycleResultSchema,
  CoreChatSnapshotGetResultSchema,
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
  collectionEntryId,
  mcpServerEntryId,
  pluginEntryId,
  skillEntryId,
  type CanopyErrorPayload,
  type CatalogCloudModels,
  type CatalogEntry,
} from '@canopy/protocol/canopy-core';
import {
  readProjectableCloudModel,
  toModelCatalog,
  type ModelCatalog,
  type ModelLibraryAccess,
  type ProjectableCloudModelOption,
} from '@canopy/protocol/models';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogMcpServer,
  RemoteControlPluginCatalogPlugin,
  RemoteControlPluginCatalogSkill,
} from '@canopy/protocol/remote-control/shell';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';
import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
  type CanopyCoreRelayLikeReply,
} from './invoker';
import {
  CoreCoworkOutcomeUnknownError,
  isUnknownWriteError,
} from './unknown-outcome';

export interface CloudChatCatalogScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type CloudChatCatalogStatus = 'loading' | 'ready' | 'error';

export interface CloudChatCatalogState {
  status: CloudChatCatalogStatus;
  models: ModelCatalog;
  plugins: RemoteControlPluginCatalog | null;
  unavailableMcpServers: readonly RemoteControlPluginCatalogMcpServer[];
  entries: readonly CatalogEntry[];
  thisDesktopUploads: boolean;
  selections: RemoteControlChatTabPluginSelections;
  selectionRevision: number | null;
  selectionDefaultsRevision: string | null;
  selectionConflict: boolean;
  currentModel: string | undefined;
}

export interface CloudChatCatalog {
  readonly store: StoreApi<CloudChatCatalogState>;
  refresh(): Promise<void>;
  setModel(modelId: string): Promise<void>;
  setSelections(
    next: RemoteControlChatTabPluginSelections,
    basedOnDefaultsRevision?: string,
  ): Promise<void>;
}

export class CatalogDefaultsChangedError extends Error {
  constructor() {
    super(
      "This project's default plugins changed. Check the list and try again.",
    );
    this.name = 'CatalogDefaultsChangedError';
  }
}

export const CATALOG_CHANGE_UNKNOWN =
  "Couldn't confirm that change. Showing the current setting.";

const MODEL_ENTRY_PREFIX = 'model:';
const SET_MODEL_PROVIDERS = [
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
] as const;

const SKILL_SOURCE_LABELS: Readonly<Record<CatalogEntry['source'], string>> = {
  bundled: 'Built-in',
  user: 'Custom skills',
  workspace: 'Project',
  plugin: 'Plugin',
  remote: 'Curated',
};

const emptySelections = (): RemoteControlChatTabPluginSelections => ({
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
});

function projectableModelOf(
  entry: CatalogEntry,
): ProjectableCloudModelOption | null {
  const { content } = entry;
  if (content.kind !== 'model' || !entry.entryId.startsWith(MODEL_ENTRY_PREFIX))
    return null;
  return {
    id: entry.entryId.slice(MODEL_ENTRY_PREFIX.length),
    label: entry.name,
    ...(entry.description === '' ? {} : { description: entry.description }),
    provider: content.providerId,
    family: null,
    ...(content.harness === undefined ? {} : { harness: content.harness }),
    ...(content.contextWindow === null
      ? {}
      : { contextWindow: content.contextWindow }),
    ...(content.thinkingLevels === undefined || content.thinkingLevels === null
      ? {}
      : { thinkingLevels: content.thinkingLevels }),
    ...(content.fastMode === undefined
      ? {}
      : { fastModeSupported: content.fastMode }),
  };
}

export function cloudChatModels(
  entries: readonly CatalogEntry[],
  cloudModels?: CatalogCloudModels,
): ModelCatalog {
  if (cloudModels === undefined)
    return toModelCatalog(
      entries.flatMap((entry) => {
        const row =
          entry.availability === 'available' ? projectableModelOf(entry) : null;
        return row === null ? [] : [row];
      }),
      null,
    );
  return hostedModelCatalog(cloudModels).filter(
    (option) => option.libraryEligibility !== 'locked',
  );
}

function hostedModelCatalog(cloudModels: CatalogCloudModels): ModelCatalog {
  return toModelCatalog(
    cloudModels.models.flatMap((model) => {
      const row = readProjectableCloudModel(model);
      return row === null ? [] : [row];
    }),
    cloudModels.defaultModelId,
  );
}

export function cloudChatPickerModels(cloudModels?: CatalogCloudModels): {
  readonly access: Exclude<ModelLibraryAccess, 'unlocked'>;
  readonly models: ModelCatalog;
} | null {
  const access = cloudModels?.modelLibrary;
  if (cloudModels === undefined || access === undefined) return null;
  if (access === 'unlocked') return null;
  const models = hostedModelCatalog(cloudModels);
  return models.some((option) => option.libraryEligibility === 'locked')
    ? { access, models }
    : null;
}

interface MappedCatalog {
  readonly models: ModelCatalog;
  readonly plugins: RemoteControlPluginCatalog;
  readonly unavailableMcpServers: readonly RemoteControlPluginCatalogMcpServer[];
  readonly refs: ReadonlyMap<
    string,
    Partial<RemoteControlChatTabPluginSelections>
  >;
  readonly withoutRef: number;
}

function mapCloudChatCatalog(
  entries: readonly CatalogEntry[],
  selectedEntryIds: readonly string[] = [],
  cloudModels?: CatalogCloudModels,
): MappedCatalog {
  const selected = new Set(selectedEntryIds);
  const skills: RemoteControlPluginCatalogSkill[] = [];
  const plugins: RemoteControlPluginCatalogPlugin[] = [];
  const mcpServers: RemoteControlPluginCatalogMcpServer[] = [];
  const unavailableMcpServers: RemoteControlPluginCatalogMcpServer[] = [];
  const refs = new Map<string, Partial<RemoteControlChatTabPluginSelections>>();
  let withoutRef = 0;
  for (const entry of entries) {
    const { content } = entry;
    switch (content.kind) {
      case 'skill': {
        const ref = content.selectionRef;
        if (ref === undefined) {
          withoutRef += 1;
          break;
        }
        const id = skillEntryId(ref);
        refs.set(id, { skillRefs: [ref] });
        if (entry.availability !== 'available') break;
        if (ref.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID && !selected.has(id))
          break;
        skills.push({
          harnessCompatibility: parseHarnessCompatibility(
            entry.harnessCompatibility,
          ),
          sourceId: ref.sourceId,
          skillName: ref.skillName,
          name: entry.name,
          description: entry.description,
          source: entry.sourceLabel ?? SKILL_SOURCE_LABELS[entry.source],
          ...(entry.source === 'bundled' ? { builtIn: true } : {}),
        });
        break;
      }
      case 'plugin': {
        const ref = content.selectionRef;
        if (ref === undefined) {
          withoutRef += 1;
          break;
        }
        refs.set(pluginEntryId(ref), { pluginRefs: [ref] });
        if (entry.availability !== 'available') break;
        const support = content.manifest.providerSupport;
        plugins.push({
          harnessCompatibility: parseHarnessCompatibility(
            entry.harnessCompatibility,
          ),
          marketplaceId: ref.marketplaceId,
          pluginName: ref.pluginName,
          name: entry.name,
          description: entry.description,
          marketplaceName: entry.sourceLabel ?? 'Marketplace',
          claudeSupported: support?.claude ?? true,
          codexSupported: support?.codex ?? true,
        });
        break;
      }
      case 'mcp_server': {
        const ref = content.selectionRef;
        if (ref === undefined) {
          withoutRef += 1;
          break;
        }
        refs.set(mcpServerEntryId(ref), { mcpServerRefs: [ref] });
        const connectionState =
          content.connectionState ??
          (entry.availability === 'auth_required'
            ? 'reauth_required'
            : undefined);
        (entry.availability === 'available'
          ? mcpServers
          : unavailableMcpServers
        ).push({
          harnessCompatibility: parseHarnessCompatibility(
            entry.harnessCompatibility,
          ),
          serverId: ref.serverId,
          configId: ref.configId,
          serverName: entry.name,
          configName: entry.name,
          description: entry.description,
          transport: content.transport === 'stdio' ? 'command' : 'http',
          ...(connectionState === undefined ? {} : { connectionState }),
          ...(entry.availability === 'disabled'
            ? { connectionEnabled: false }
            : {}),
          ...(content.authIntegrationId === null
            ? {}
            : { connectionId: content.authIntegrationId }),
          ...(content.enabledTools === undefined
            ? {}
            : { enabledTools: content.enabledTools }),
        });
        break;
      }
      default:
        break;
    }
  }
  return {
    models: cloudChatModels(entries, cloudModels),
    plugins: { collections: [], skills, plugins, mcpServers },
    unavailableMcpServers,
    refs,
    withoutRef,
  };
}

function selectionsOf(
  ids: readonly string[],
  refs: MappedCatalog['refs'],
): RemoteControlChatTabPluginSelections {
  const selections = emptySelections();
  for (const id of ids) {
    const ref = refs.get(id);
    if (ref === undefined) continue;
    selections.skillRefs.push(...(ref.skillRefs ?? []));
    selections.pluginRefs.push(...(ref.pluginRefs ?? []));
    selections.mcpServerRefs?.push(...(ref.mcpServerRefs ?? []));
  }
  return selections;
}

function unwrap(
  reply:
    | { ok: true; value: unknown }
    | { ok: false; error: CanopyErrorPayload },
): unknown {
  if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
  return reply.value;
}

const isRevisionConflict = (error: unknown): boolean =>
  error instanceof CoreCoworkRequestError &&
  error.payload.code === 'core.chat.revisionConflict';

const isDefaultsChanged = (error: unknown): boolean =>
  isRevisionConflict(error) &&
  error instanceof CoreCoworkRequestError &&
  typeof error.payload.details === 'object' &&
  error.payload.details !== null &&
  'cloudCode' in error.payload.details &&
  error.payload.details.cloudCode === 'workspace_defaults_changed';

async function readCatalogSnapshotReply(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
  latch: { compatibilityRefused: boolean },
): Promise<CanopyCoreRelayLikeReply> {
  const params = {
    scope: { workspaceId },
    kinds: [],
    includeUnavailable: true,
  };
  const atSchemaRevision = (): Promise<CanopyCoreRelayLikeReply> =>
    invoker.request('core.catalog.snapshot.get', {
      ...params,
      revision: CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION,
    });
  if (latch.compatibilityRefused) return atSchemaRevision();
  const reply = await invoker.request('core.catalog.snapshot.get', {
    ...params,
    revision: CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
  });
  if (reply.ok || reply.error.kind !== 'invalid_argument') return reply;
  const fallback = await atSchemaRevision();
  if (fallback.ok) latch.compatibilityRefused = true;
  return fallback;
}

export interface CloudProjectModelOption {
  readonly id: string;
  readonly label: string;
  readonly disabled: boolean;
}

export interface CloudProjectCatalog {
  readonly plugins: RemoteControlPluginCatalog;
  readonly models: readonly CloudProjectModelOption[] | null;
}

export async function readCloudProjectCatalog(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
  selections: RemoteControlChatTabPluginSelections | null,
): Promise<CloudProjectCatalog> {
  const reply = await readCatalogSnapshotReply(invoker, workspaceId, {
    compatibilityRefused: false,
  });
  const { entries, cloudModels } = CatalogSnapshotGetResultSchema.parse(
    unwrap(reply),
  );
  const selected = (selections?.skillRefs ?? []).map((ref) =>
    skillEntryId(ref),
  );
  return {
    plugins: mapCloudChatCatalog(entries, selected).plugins,
    models:
      cloudModels === undefined
        ? null
        : cloudModels.models.map((model) => ({
            id: model.id,
            label: model.label,
            disabled: model.libraryEligibility === 'locked',
          })),
  };
}

export function createCloudChatCatalog(
  invoker: CoreCoworkInvoker,
  scope: CloudChatCatalogScope,
  options: {
    readonly logDev?: (message: string) => void;
  } = {},
): CloudChatCatalog {
  const store = createStore<CloudChatCatalogState>(() => ({
    status: 'loading',
    models: [],
    plugins: null,
    unavailableMcpServers: [],
    entries: [],
    thisDesktopUploads: false,
    selections: emptySelections(),
    selectionRevision: null,
    selectionDefaultsRevision: null,
    selectionConflict: false,
    currentModel: undefined,
  }));
  let refs: MappedCatalog['refs'] = new Map();
  let reads = 0;
  let savedModel: string | undefined;
  let modelChoice = 0;
  let modelWrites: Promise<void> = Promise.resolve();
  let pendingModels = 0;
  let modelEpoch = 0;
  let selectionChoice = 0;
  let selectionWrites: Promise<void> = Promise.resolve();

  const envelope = (): {
    projectId: string;
    worktreeId: string;
    commandId: string;
    _meta: { idempotencyKey: string };
  } => {
    const commandId = globalThis.crypto.randomUUID();
    return {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      commandId,
      _meta: { idempotencyKey: commandId },
    };
  };

  const revisionLatch = { compatibilityRefused: false };
  const readSnapshot = (): Promise<CanopyCoreRelayLikeReply> =>
    readCatalogSnapshotReply(invoker, scope.workspaceId, revisionLatch);

  async function refresh(conflict = false): Promise<void> {
    const read = ++reads;
    const epochAtRead = modelEpoch;
    try {
      const [snapshot, selection, chat] = await Promise.all([
        readSnapshot(),
        invoker.request('core.catalog.selection.get', {
          scope: { chatId: scope.chatId },
        }),
        invoker.request('core.chat.snapshot.get', {
          scope: {
            workspaceId: scope.workspaceId,
            worktreeId: scope.worktreeId,
          },
          chatId: scope.chatId,
        }),
      ]);
      const { entries, cloudModels, thisDesktopUploads } =
        CatalogSnapshotGetResultSchema.parse(unwrap(snapshot));
      const selected = CatalogSelectionGetResultSchema.parse(unwrap(selection));
      const tab = CoreChatSnapshotGetResultSchema.parse(
        unwrap(chat),
      ).tabs.items.find((item) => item.chatId === scope.chatId);
      const model = tab?.settings?.model ?? tab?.modelId ?? undefined;
      if (read !== reads) return;
      const readModel =
        epochAtRead === modelEpoch && pendingModels === 0 ? model : undefined;
      if (readModel !== undefined) savedModel = readModel;
      const mapped = mapCloudChatCatalog(
        entries,
        selected.selectedItemIds,
        cloudModels,
      );
      if (mapped.withoutRef > 0)
        options.logDev?.(
          `[cloud-chat-catalog] ${mapped.withoutRef} catalog entries carry no selection ref and are left out of the picker`,
        );
      refs = mapped.refs;
      store.setState({
        status: 'ready',
        models: mapped.models,
        plugins: mapped.plugins,
        unavailableMcpServers: mapped.unavailableMcpServers,
        entries,
        thisDesktopUploads: thisDesktopUploads === true,
        selections: selectionsOf(selected.selectedItemIds, mapped.refs),
        selectionRevision: selected.revision,
        selectionDefaultsRevision: selected.defaultsRevision ?? null,
        selectionConflict: conflict,
        ...(readModel === undefined ? {} : { currentModel: readModel }),
      });
    } catch (error) {
      if (read === reads) store.setState({ status: 'error' });
      throw error;
    }
  }

  return {
    store,
    refresh: () => refresh(),

    setModel: async (modelId) => {
      const option = store
        .getState()
        .models.find((model) => model.id === modelId);
      const providerType =
        SET_MODEL_PROVIDERS.find(
          (provider) =>
            provider === option?.provider || provider === option?.harness,
        ) ?? 'claude';
      const choice = ++modelChoice;
      if (savedModel === undefined) savedModel = store.getState().currentModel;
      store.setState({ currentModel: modelId });
      const write = modelWrites.then(async () => {
        CoreChatLifecycleResultSchema.parse(
          unwrap(
            await invoker.request('core.chat.update', {
              ...envelope(),
              action: {
                type: 'chat.set_model',
                tabId: scope.chatId,
                model: modelId,
                providerType,
              },
            }),
          ),
        );
      });
      modelWrites = write.catch(() => undefined);
      pendingModels += 1;
      modelEpoch += 1;
      let unknown = false;
      try {
        await write;
        savedModel = modelId;
      } catch (error) {
        unknown = isUnknownWriteError(error);
        if (!unknown) {
          if (choice === modelChoice)
            store.setState({ currentModel: savedModel });
          throw error;
        }
      } finally {
        pendingModels -= 1;
        modelEpoch += 1;
      }
      if (!unknown) return;
      if (choice === modelChoice)
        await refresh().catch(() => {
          if (choice === modelChoice)
            store.setState({ currentModel: savedModel });
        });
      throw new CoreCoworkOutcomeUnknownError(CATALOG_CHANGE_UNKNOWN);
    },

    setSelections: async (next, basedOnDefaultsRevision) => {
      const pluginSelections = {
        collectionIds: next.collectionIds.filter((id) =>
          refs.has(collectionEntryId(id)),
        ),
        skillRefs: next.skillRefs.filter((ref) => refs.has(skillEntryId(ref))),
        pluginRefs: next.pluginRefs.filter((ref) =>
          refs.has(pluginEntryId(ref)),
        ),
        mcpServerRefs: (next.mcpServerRefs ?? []).filter((ref) =>
          refs.has(mcpServerEntryId(ref)),
        ),
      };
      store.setState({ selectionConflict: false });
      const choice = ++selectionChoice;
      const write = selectionWrites.then(async () => {
        if (choice !== selectionChoice) return;
        CORE_CHAT_INSTRUCTION_DEFINITIONS['core.chat.update'].result.parse(
          unwrap(
            await invoker.request('core.chat.update', {
              ...envelope(),
              action: {
                type: 'chat.patch_tab_settings',
                tabId: scope.chatId,
                patch: { pluginSelections },
                ...(basedOnDefaultsRevision === undefined
                  ? {}
                  : { basedOnDefaultsRevision }),
              },
            }),
          ),
        );
      });
      selectionWrites = write.catch(() => undefined);
      try {
        await write;
      } catch (error) {
        if (isUnknownWriteError(error)) {
          if (choice === selectionChoice)
            await refresh().catch(() => undefined);
          throw new CoreCoworkOutcomeUnknownError(CATALOG_CHANGE_UNKNOWN);
        }
        if (!isRevisionConflict(error)) throw error;
        if (choice === selectionChoice) await refresh(true);
        if (isDefaultsChanged(error)) throw new CatalogDefaultsChangedError();
        return;
      }
      if (choice === selectionChoice) await refresh();
    },
  };
}
