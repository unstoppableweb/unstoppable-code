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

export type PairedTaskCatalog = ModelCatalog | 'failed';

export interface PairedComputerModelCatalogState {
  readonly persistentByDevice: ReadonlyMap<
    string,
    ReadonlyMap<string, ReadonlyMap<string, string>>
  >;
  readonly catalogsByDevice: Readonly<
    Record<string, Readonly<Record<string, PairedTaskCatalog>>>
  >;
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

const AVAILABILITY_PROVIDERS = [
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
] as const;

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

export function pairedComputerThinkingLevels(
  models: ModelCatalog | undefined,
  modelId: string | undefined,
  harness?: unknown,
): readonly ThinkingLevel[] | undefined {
  const option = resolveOption(models, modelId);
  const choice = option?.harnessChoices?.find(
    (entry) => entry.harness === harness,
  );
  if (choice) return choice.supportedThinkingLevels;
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

export function pairedChatHarness(tab: {
  readonly capturedHarness?: unknown;
  readonly executionHarness?: unknown;
  readonly providerType?: unknown;
}): AgentProviderType | undefined {
  const named =
    tab.capturedHarness ?? tab.executionHarness ?? tab.providerType ?? 'claude';
  return isKnownHarness(named) ? named : undefined;
}

export function pairedPickerLockedHarness(tab: {
  readonly capturedHarness?: unknown;
  readonly executionHarness?: unknown;
  readonly providerType?: unknown;
}): AgentExecutionHarness | undefined {
  return pairedChatHarness(tab) === 'opencode' ? 'opencode' : undefined;
}

export function pairedComputerOfferedThinkingLevels(
  listed: readonly ThinkingLevel[] | undefined,
  harness: unknown,
): readonly ThinkingLevel[] {
  if (listed !== undefined) return listed;
  return isKnownHarness(harness)
    ? getEffectiveSupportedThinkingLevelsForModel(undefined, false, harness)
    : [];
}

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
