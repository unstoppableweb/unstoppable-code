import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  CORE_INSTRUCTION_DEFINITIONS,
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

/** The cloud chat a catalog reads and writes for (web core ids, unprefixed). */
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
  /**
   * MCP servers the web core won't run now (signed out, not connected, off),
   * which the picker leaves out; a surface showing a chat's servers with
   * their state lists them from here (CAN-6608).
   */
  unavailableMcpServers: readonly RemoteControlPluginCatalogMcpServer[];
  /**
   * The snapshot's entries as read, for a surface that matches this
   * computer's items to the cloud's (CAN-6176).
   */
  entries: readonly CatalogEntry[];
  /**
   * The snapshot marks the plugins this desktop uploaded (CAN-6725), so one
   * without the mark was never copied from it. False on the web, and against
   * a web core that predates the mark.
   */
  thisDesktopUploads: boolean;
  selections: RemoteControlChatTabPluginSelections;
  /** The selection revision of the last read (`core.catalog.selection.get`). */
  selectionRevision: number | null;
  /**
   * The stamp of the project defaults the last read's selection used, which
   * a save names (CAN-9977); null when the web core sends none.
   */
  selectionDefaultsRevision: string | null;
  /** A write met a newer selection; the store re-read it. */
  selectionConflict: boolean;
  currentModel: string | undefined;
}

export interface CloudChatCatalog {
  readonly store: StoreApi<CloudChatCatalogState>;
  /** Reads the snapshot and the chat's selection. */
  refresh(): Promise<void>;
  /** `core.chat.update` action `chat.set_model` on the web core. */
  setModel(modelId: string): Promise<void>;
  /**
   * `core.chat.update` action `chat.patch_tab_settings` with the selection.
   * The web core serves chat selections there, not through
   * `core.catalog.selection.update`, and takes no expected revision; a
   * `core.chat.revisionConflict` re-reads and flags the conflict. With
   * `basedOnDefaultsRevision`, a save refused because the project's defaults
   * changed re-reads and rejects with {@link CatalogDefaultsChangedError}
   * (CAN-9977).
   */
  setSelections(
    next: RemoteControlChatTabPluginSelections,
    basedOnDefaultsRevision?: string,
  ): Promise<void>;
}

/**
 * A selection save the web core refused because the project's defaults
 * changed since the picker read them (CAN-9977). The selection was read again.
 */
export class CatalogDefaultsChangedError extends Error {
  constructor() {
    super(
      "This project's default plugins changed. Check the list and try again.",
    );
    this.name = 'CatalogDefaultsChangedError';
  }
}

/** What a model or selection change that may have landed says (CAN-7196). */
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

/** A skill's Source when the web core sends no label for it. */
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

/**
 * A model entry as the hosted catalog row it lists, for a web core that sent
 * no `cloudModels`: Core's provider is the row's vendor. The entries carry no
 * family, Legacy flag or default, so those stay absent.
 */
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

/**
 * The models a cloud chat's composer offers, projected exactly as the web's
 * picker projects them (`toModelCatalog`), so they group by vendor and family
 * and carry the AI Credits source, the Legacy flag and the owner's default
 * (CAN-6753). The rows come from the hosted catalog the web core answers at
 * revision 2, or from the entries when it sent none. A model the account's
 * library keeps locked is left out: nothing a chat runs or defaults to may be
 * one. The picker lists those through {@link cloudChatPickerModels}.
 */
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

/**
 * The rows a cloud chat's picker lists when the owner's library keeps some
 * models locked, as the web's picker lists them (CAN-6937): every model in
 * catalog order, the locked ones marked `libraryEligibility: 'locked'`, with
 * the access that says how to unlock them. Null when the catalog names no
 * access, one that unlocks nothing, or no locked model: the picker then
 * lists {@link cloudChatModels} alone, as before.
 */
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
  /** MCP servers with a ref that the web core won't run now. */
  readonly unavailableMcpServers: readonly RemoteControlPluginCatalogMcpServer[];
  /** Selection refs by entry id, from the entries' own `selectionRef`. */
  readonly refs: ReadonlyMap<
    string,
    Partial<RemoteControlChatTabPluginSelections>
  >;
  readonly withoutRef: number;
}

/**
 * The snapshot as the shared pickers read it. Only entries the web core will
 * run are offered: a locked model or an unavailable capability is left out of
 * the lists (the cloud composer has no unlock or sign-in flow), while its ref
 * is kept so saving a selection does not drop it. Entries without a ref are
 * left out entirely. The models come from {@link cloudChatModels}, from the
 * revision 2 `cloudModels` when the snapshot carries them.
 *
 * Source reads the web core's label for each entry, never a raw id. A curated
 * skill is a member of a curated plugin the catalog also lists, so it is
 * offered through that plugin, as the web's picker does, and listed on its
 * own only while `selectedEntryIds` names it (CAN-6397).
 */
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
          // The marketplace's name; its id is `marketplace:<uuid>` or
          // `cloud-curated`, which no one should read.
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
        // A server that needs signing in may carry no state of its own.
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

/** The selection the ids name, through the refs the snapshot carried. */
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

/** The web core's refusal of a save made against older defaults. */
const isDefaultsChanged = (error: unknown): boolean =>
  isRevisionConflict(error) &&
  error instanceof CoreCoworkRequestError &&
  typeof error.payload.details === 'object' &&
  error.payload.details !== null &&
  'cloudCode' in error.payload.details &&
  error.payload.details.cloudCode === 'workspace_defaults_changed';

/**
 * A project's catalog snapshot read (`core.catalog.snapshot.get`), at the
 * compatibility revision first. Older web cores reject that optional
 * revision at parameter validation, so only that refusal retries this read
 * at the existing model-catalog revision. Transient and permission failures
 * keep their own error and never downgrade it. `latch` remembers a web core
 * that refused, so the reads after it skip the rejected request.
 */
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
  // Latch only when the older revision succeeds, which shows the revision
  // was what the web core refused.
  const fallback = await atSchemaRevision();
  if (fallback.ok) latch.compatibilityRefused = true;
  return fallback;
}

/** A default model a cloud project's settings offer. */
export interface CloudProjectModelOption {
  readonly id: string;
  readonly label: string;
  /** Listed but not choosable: the account's library keeps it locked. */
  readonly disabled: boolean;
}

/** What a cloud project's settings choose its defaults from. */
export interface CloudProjectCatalog {
  readonly plugins: RemoteControlPluginCatalog;
  /** Null when the web core answered no hosted model catalog. */
  readonly models: readonly CloudProjectModelOption[] | null;
}

/**
 * What a cloud project's defaults are chosen from (CAN-7053), from one read
 * of its catalog snapshot. The plugins are mapped as a chat's picker maps
 * them, so the project's settings offer what its chats offer; a curated
 * skill the defaults already name stays on offer, as a chat's selected one
 * does. The models are the hosted catalog's rows in its order, as the web's
 * settings dialog lists them: a model the library keeps locked is listed
 * but can't be chosen.
 */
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

/** The catalog of one cloud chat over the web core (CAN-5972). */
export function createCloudChatCatalog(
  invoker: CoreCoworkInvoker,
  scope: CloudChatCatalogScope,
  options: {
    /** Development diagnostics only; never user copy. */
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
  // Model writes run one at a time, in the order chosen. Only the latest
  // choice may roll the display back, and only to the last saved model.
  let savedModel: string | undefined;
  let modelChoice = 0;
  let modelWrites: Promise<void> = Promise.resolve();
  let pendingModels = 0;
  // Moves when a model write starts or settles, so a read that overlapped one
  // never projects its model.
  let modelEpoch = 0;
  // Capability writes run one at a time; a write a newer choice superseded
  // while it waited is never sent, so the newest choice is the last applied.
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

  // Set once a web core refuses the compatibility revision, so later
  // refreshes of this catalog skip the rejected request.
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
      // A choice made or still saving since the read began wins over it.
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
      // The web core derives the provider from the model; the wire still
      // requires one, so send the row's own provider or harness.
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
        // Its answer never came, so it may have landed: the chat is read
        // again below, never rolled back to a model it may no longer have
        // (CAN-7196).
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
          // Unread: the last saved model is the one known to stand.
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
        // Update's own result: a save's capability state may exceed the
        // lifecycle catchall's 32 KiB JSON bound (CAN-6092).
        CORE_INSTRUCTION_DEFINITIONS['core.chat.update'].result.parse(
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
        // Its answer never came, so it may have landed: the selection is
        // read again and shown as it stands (CAN-7196).
        if (isUnknownWriteError(error)) {
          if (choice === selectionChoice)
            await refresh().catch(() => undefined);
          throw new CoreCoworkOutcomeUnknownError(CATALOG_CHANGE_UNKNOWN);
        }
        if (!isRevisionConflict(error)) throw error;
        if (choice === selectionChoice) await refresh(true);
        // The picker stays open and moves the person's edits onto the
        // selection just read, instead of closing on a save that never landed.
        if (isDefaultsChanged(error)) throw new CatalogDefaultsChangedError();
        return;
      }
      if (choice === selectionChoice) await refresh();
    },
  };
}
