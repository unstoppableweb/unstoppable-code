import { create } from 'zustand';
import type {
  AgentExecutionHarness,
  ModelCatalog,
  ModelCatalogOption,
  ModelCatalogProvider,
} from '@canopy/protocol/models';
import {
  getEffectiveSupportedThinkingLevelsForModel,
  type AgentProviderType,
} from '@canopy/desktop-shared/types';
import {
  readRemoteControlProviderSetupStatuses,
  type RemoteControlChatProviderAvailability,
} from '@canopy/protocol/remote-control/shell';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { pairedComputerAddress } from '@/stores/remoteControlStore';

/** A paired task's catalog, or that its last read failed (CAN-8352). */
export type PairedTaskCatalog = ModelCatalog | 'failed';

export interface PairedComputerModelCatalogState {
  /** Task catalogs are shared; Persistent proof belongs to one chat and model. */
  readonly persistentByDevice: ReadonlyMap<
    string,
    ReadonlyMap<string, ReadonlyMap<string, string>>
  >;
  /**
   * Each paired computer's projected catalog per task (`pairedTaskCatalogKey`),
   * from its own targeted session snapshot (CAN-8352): its rows resolve
   * harnesses and Agents as that computer runs them.
   */
  readonly catalogsByDevice: Readonly<
    Record<string, Readonly<Record<string, PairedTaskCatalog>>>
  >;
  /**
   * Which providers each paired computer can run now, as it reports them
   * (CAN-8351). Absent until read, and for a computer too old to say: its
   * managed-runtime rows then stay disabled.
   */
  readonly availabilityByDevice: Readonly<
    Record<string, RemoteControlChatProviderAvailability>
  >;
}

export const usePairedComputerModelCatalogStore =
  create<PairedComputerModelCatalogState>(() => ({
    persistentByDevice: new Map(),
    catalogsByDevice: {},
    availabilityByDevice: {},
  }));

// Only the managed runtimes. The paired catalog's Claude, Codex and Ollama
// rows carry no funding, so the picker would close them on a native
// sign-out that AI Credits or workspace credentials still run past.
const AVAILABILITY_PROVIDERS = [
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
] as const;

/**
 * A paired computer's managed-runtime availability, as it sent it in its
 * session snapshot (CAN-8351): only those providers with boolean values, and
 * known setup states. Anything else reads as not reported.
 */
export function readPairedProviderAvailability(
  value: unknown,
): RemoteControlChatProviderAvailability | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const availability: RemoteControlChatProviderAvailability = {};
  for (const provider of AVAILABILITY_PROVIDERS) {
    const ready: unknown = Reflect.get(value, provider);
    if (typeof ready === 'boolean') availability[provider] = ready;
  }
  const setup = readRemoteControlProviderSetupStatuses(
    Reflect.get(value, 'setup'),
  );
  if (setup !== undefined) availability.setup = setup;
  return availability;
}

/**
 * Records a paired computer's provider availability, or forgets it when the
 * read failed or the computer didn't report it, so its managed-runtime rows
 * stay disabled (CAN-8351).
 */
export function publishPairedComputerProviderAvailability(
  deviceId: string,
  availability: RemoteControlChatProviderAvailability | undefined,
): void {
  usePairedComputerModelCatalogStore.setState((current) => {
    const availabilityByDevice = { ...current.availabilityByDevice };
    if (availability === undefined) delete availabilityByDevice[deviceId];
    else availabilityByDevice[deviceId] = availability;
    return { availabilityByDevice };
  });
}

/** The provider availability a paired computer reported for its chats. */
export function pairedComputerProviderAvailability(
  state: PairedComputerModelCatalogState,
  projectId: string,
): RemoteControlChatProviderAvailability | undefined {
  const parsed = pairedComputerAddress(projectId);
  return parsed === null
    ? undefined
    : state.availabilityByDevice[parsed.deviceId];
}

export function pairedTaskCatalogKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${workspaceLocalId}\u0000${worktreeLocalId}`;
}

/**
 * Records a paired task's catalog as its computer sent it, or, with
 * undefined, that the read failed or sent none this window can read
 * (CAN-8352). Another task's catalog stays.
 */
export function publishPairedTaskCatalog(
  deviceId: string,
  task: { readonly workspaceLocalId: string; readonly worktreeLocalId: string },
  catalog: ModelCatalog | undefined,
  persistentModels?: ReadonlyMap<string, string>,
): void {
  const key = pairedTaskCatalogKey(task.workspaceLocalId, task.worktreeLocalId);
  usePairedComputerModelCatalogStore.setState((current) => {
    const persistentByDevice = new Map(current.persistentByDevice);
    const tasks = new Map(persistentByDevice.get(deviceId));
    if (catalog && persistentModels?.size) tasks.set(key, persistentModels);
    else tasks.delete(key);
    persistentByDevice.set(deviceId, tasks);
    return {
      persistentByDevice,
      catalogsByDevice: {
        ...current.catalogsByDevice,
        [deviceId]: {
          ...current.catalogsByDevice[deviceId],
          [key]: catalog ?? 'failed',
        },
      },
    };
  });
}

export function forgetPairedPersistentModels(deviceId?: string): void {
  usePairedComputerModelCatalogStore.setState((current) => {
    if (deviceId === undefined) return { persistentByDevice: new Map() };
    if (!current.persistentByDevice.has(deviceId)) return current;
    const persistentByDevice = new Map(current.persistentByDevice);
    persistentByDevice.delete(deviceId);
    return { persistentByDevice };
  });
}

export function pairedChatHasPersistent(
  state: PairedComputerModelCatalogState,
  projectId: string,
  worktreeId: string,
  chatId: string,
  model: string,
): boolean {
  const project = pairedComputerAddress(projectId);
  const worktree = pairedComputerAddress(worktreeId);
  const chat = pairedComputerAddress(chatId);
  if (
    !project ||
    worktree?.deviceId !== project.deviceId ||
    chat?.deviceId !== project.deviceId
  )
    return false;
  return (
    state.persistentByDevice
      .get(project.deviceId)
      ?.get(pairedTaskCatalogKey(project.localId, worktree.localId))
      ?.get(chat.localId) === model
  );
}

/** Forgets every task catalog of a computer, or of all of them. */
export function forgetPairedTaskCatalogs(deviceId?: string): void {
  forgetPairedPersistentModels(deviceId);
  usePairedComputerModelCatalogStore.setState((current) => {
    if (deviceId === undefined)
      return Object.keys(current.catalogsByDevice).length === 0
        ? current
        : { catalogsByDevice: {} };
    if (!(deviceId in current.catalogsByDevice)) return current;
    const catalogsByDevice = { ...current.catalogsByDevice };
    delete catalogsByDevice[deviceId];
    return { catalogsByDevice };
  });
}

export function clearPairedComputerModelCatalog(deviceId?: string): void {
  forgetPairedTaskCatalogs(deviceId);
  usePairedComputerModelCatalogStore.setState((current) => {
    if (deviceId === undefined)
      return Object.keys(current.availabilityByDevice).length === 0
        ? current
        : { availabilityByDevice: {} };
    if (!(deviceId in current.availabilityByDevice)) return current;
    const availabilityByDevice = { ...current.availabilityByDevice };
    delete availabilityByDevice[deviceId];
    return { availabilityByDevice };
  });
}

/**
 * The catalog of the paired task a chat is in (CAN-8352): undefined until
 * its computer's read answers, 'failed' when it failed.
 */
export function pairedTaskCatalog(
  state: PairedComputerModelCatalogState,
  projectId: string,
  worktreeId: string | undefined,
): PairedTaskCatalog | undefined {
  const project = pairedComputerAddress(projectId);
  const worktree =
    worktreeId === undefined ? null : pairedComputerAddress(worktreeId);
  if (project === null || worktree?.deviceId !== project.deviceId)
    return undefined;
  return state.catalogsByDevice[project.deviceId]?.[
    pairedTaskCatalogKey(project.localId, worktree.localId)
  ];
}

/** A paired catalog's row for a model, by its id or one of its aliases. */
function resolveOption(
  models: ModelCatalog | undefined,
  modelId: string | undefined,
): ModelCatalogOption | undefined {
  if (models === undefined || modelId === undefined) return undefined;
  return (
    models.find((option) => option.id === modelId) ??
    models.find(
      (option) =>
        option.canonicalModelId === modelId ||
        option.aliases?.includes(modelId) === true,
    )
  );
}

/**
 * The route a paired pick runs on, for the switch dialog and its
 * confirmation (CAN-8352): the harness the picker resolved, else the row's
 * own, and that harness's provider there, never the row's label. Undefined
 * parts when that computer's catalog doesn't say.
 */
export function pairedPickedRoute(
  models: ModelCatalog | undefined,
  modelId: string,
  picked: AgentExecutionHarness | undefined,
): {
  readonly provider: Exclude<ModelCatalogProvider, 'unknown'> | undefined;
  readonly harness: AgentExecutionHarness | undefined;
} {
  const option = models?.find((row) => row.id === modelId);
  const harness = picked ?? option?.harness;
  const provider =
    harness === undefined
      ? option?.provider
      : (option?.harnessChoices?.find((choice) => choice.harness === harness)
          ?.provider ??
        (harness === option?.harness ? option.provider : harness));
  return { provider: provider === 'unknown' ? undefined : provider, harness };
}

/**
 * What a paired chat's picker says while its task's catalog isn't there
 * (CAN-8352): that it waits for it, or that it failed, with a retry. Never
 * an empty list.
 */
export function pairedCatalogNotice(
  task: PairedTaskCatalog | undefined,
  retry: () => void,
):
  | {
      readonly title: string;
      readonly action?: {
        readonly label: string;
        readonly onClick: () => void;
      };
    }
  | undefined {
  const action = { label: 'Try again', onClick: retry };
  if (Array.isArray(task))
    return task.length > 0
      ? undefined
      : { title: 'The paired computer offers no models for this task', action };
  return task === 'failed'
    ? {
        title: "Couldn't load the paired computer's models",
        action,
      }
    : { title: "Waiting for the paired computer's models" };
}

export function pairedComputerModelLabel(
  models: ModelCatalog | undefined,
  modelId: string | undefined,
): string | undefined {
  if (modelId === undefined) return undefined;
  return resolveOption(models, modelId)?.label ?? modelId;
}

/**
 * The thinking levels a paired computer lists for its chat's model
 * (CAN-8142), or undefined when it lists none and the harness's default
 * levels apply.
 */
export function pairedComputerThinkingLevels(
  models: ModelCatalog | undefined,
  modelId: string | undefined,
  harness?: unknown,
): readonly ThinkingLevel[] | undefined {
  const option = resolveOption(models, modelId);
  // The route the chat runs on lists its own levels (CAN-8352).
  const choice = option?.harnessChoices?.find(
    (entry) => entry.harness === harness,
  );
  if (choice) return choice.supportedThinkingLevels;
  // Another route's levels never stand in: the harness's defaults apply.
  return harness === undefined ||
    option?.harness === undefined ||
    option.harness === harness
    ? option?.supportedThinkingLevels
    : undefined;
}

const KNOWN_HARNESSES: ReadonlySet<string> = new Set<AgentProviderType>([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
]);

function isKnownHarness(value: unknown): value is AgentProviderType {
  return typeof value === 'string' && KNOWN_HARNESSES.has(value);
}

/**
 * The harness that runs a paired chat (CAN-8142), off its computer's tab:
 * the captured harness, then the execution harness, then the provider.
 * The first one the tab names decides; one this window doesn't know gives
 * undefined, never another field's value. None named runs Claude.
 */
export function pairedChatHarness(tab: {
  readonly capturedHarness?: unknown;
  readonly executionHarness?: unknown;
  readonly providerType?: unknown;
}): AgentProviderType | undefined {
  const named =
    tab.capturedHarness ?? tab.executionHarness ?? tab.providerType ?? 'claude';
  return isKnownHarness(named) ? named : undefined;
}

/**
 * OpenCode for an OpenCode chat, which the paired computer keeps on
 * OpenCode whatever is picked (CAN-8352). Other chats switch providers
 * through the dialog, so they get no lock.
 */
export function pairedPickerLockedHarness(tab: {
  readonly capturedHarness?: unknown;
  readonly executionHarness?: unknown;
  readonly providerType?: unknown;
}): AgentExecutionHarness | undefined {
  return pairedChatHarness(tab) === 'opencode' ? 'opencode' : undefined;
}

/**
 * The thinking levels a paired chat offers (CAN-8142): the ones its computer
 * lists for the model, or, when it lists none, the defaults of the harness
 * that runs the chat. Never this computer's catalog, which may know the
 * model differently, and none for a harness this window doesn't know.
 */
export function pairedComputerOfferedThinkingLevels(
  listed: readonly ThinkingLevel[] | undefined,
  harness: unknown,
): readonly ThinkingLevel[] {
  if (listed !== undefined) return listed;
  return isKnownHarness(harness)
    ? getEffectiveSupportedThinkingLevelsForModel(undefined, false, harness)
    : [];
}

/**
 * The thinking levels a paired chat offers (CAN-8142), the only source of
 * them: what its computer lists for the chat's model, else the defaults of
 * the harness that runs the chat, else none.
 */
export function pairedChatThinkingLevels(
  models: ModelCatalog | undefined,
  tab: {
    readonly model?: string;
    readonly capturedHarness?: unknown;
    readonly executionHarness?: unknown;
    readonly providerType?: unknown;
  },
): readonly ThinkingLevel[] {
  return pairedComputerOfferedThinkingLevels(
    pairedComputerThinkingLevels(models, tab.model, pairedChatHarness(tab)),
    pairedChatHarness(tab),
  );
}

/**
 * Picker catalog for a paired computer chat: lists the paired computer's own
 * models, and preserves the chat's current model as an unavailable row if it
 * is not present in the snapshot (never falls back to this computer's catalog).
 */
export function pairedComputerPickerModels(
  models: ModelCatalog | undefined,
  currentModel: string | undefined,
): ModelCatalog {
  const base = models ?? [];
  if (
    currentModel === undefined ||
    currentModel.length === 0 ||
    base.some((option) => option.id === currentModel)
  ) {
    return base;
  }
  return [
    ...base,
    {
      id: currentModel,
      label: currentModel,
      kind: 'model',
      provider: 'unknown',
      available: false,
    },
  ];
}
