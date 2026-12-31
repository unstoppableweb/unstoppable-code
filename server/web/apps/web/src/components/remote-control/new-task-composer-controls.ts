import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatProviderAvailability,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatThinkingLevel,
} from '@canopy/protocol/remote-control/shell';
import {
  resolveModelSelectionMetadata,
  type AgentExecutionHarness,
  type ModelCatalog,
  type ModelCatalogOption,
} from '@canopy/protocol/models';
import {
  clampModelThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import type { ChatThinkingProviderHint } from '@canopy/ui-shared/lib';
import { resolveModelOptionProviderType } from '@canopy/ui-app';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { withoutPersistent } from '@/lib/remote-control/ordinary-model-catalog';
import type {
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
  RemoteControlWorktreeEntity,
} from './remote-control-types';
import {
  resolveComposerControlsView,
  type ComposerControlsData,
  type ComposerControlsView,
  type ComposerPlaceholderInput,
} from './chat/composer-controls-view';

export interface NewTaskModelCatalog {
  readonly availableModels?: ModelCatalog;
  readonly providerAvailability?: RemoteControlChatProviderAvailability;
}

export interface NewTaskReferenceChat extends NewTaskModelCatalog {
  readonly model?: string;
  readonly modelLabel?: string;
  readonly providerType?: string;
  readonly thinkingLevel?: RemoteControlChatThinkingLevel;
  readonly planMode?: boolean;
  readonly fastMode?: boolean;
  readonly pluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
  readonly modelRoutingSupported?: true;
}

export interface NewTaskComposerControlsInput {
  readonly projectDefaultModel?: string;
  readonly isGuest: boolean;
  readonly isCowork: boolean;
  readonly targetIsCloud: boolean;
  readonly cloudWorkspace: boolean;
  readonly hasWorktreeCreationAffordances: boolean;
  readonly referenceChat?: NewTaskReferenceChat;
  readonly coworkReferenceChat?: NewTaskReferenceChat;
  readonly controlsWorktree?: NewTaskModelCatalog & {
    readonly modelRoutingSupported?: true;
  };
  readonly carrierCatalog: NewTaskModelCatalog;
  readonly shellCatalog: NewTaskModelCatalog;
  readonly selectedModel?: string;
  readonly selectedHarness?: AgentExecutionHarness;
  readonly thinkingLevelOverride?: ThinkingLevel;
  readonly planModeOverride?: boolean;
  readonly fastModeOverride?: boolean;
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  readonly cloudDefaults: boolean;
  readonly catalogPending?: boolean;
  readonly cloudDefaultPluginSelections?: RemoteControlChatTabPluginSelections;
}

export function coworkReferenceChatFor(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): RemoteControlSessionShellState['standaloneChats'][number] | undefined {
  return state.standaloneChats
    .filter(
      (chat) =>
        chat.projectLocalId === workspaceLocalId && chat.archived !== true,
    )
    .slice()
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
}

export function carrierModelCatalog(
  state: Pick<
    RemoteControlSessionShellState,
    'standaloneChats' | 'chatSummaries'
  >,
  targetIsCloud: boolean,
): {
  availableModels?: ModelCatalog;
  providerAvailability?: RemoteControlChatProviderAvailability;
} {
  const carriers = [...state.standaloneChats, ...state.chatSummaries].filter(
    (carrier) => isCloudLocalId(carrier.localId) === targetIsCloud,
  );
  return {
    availableModels: carriers.find(
      (carrier) => carrier.availableModels !== undefined,
    )?.availableModels,
    providerAvailability: carriers.find(
      (carrier) => carrier.providerAvailability !== undefined,
    )?.providerAvailability,
  };
}

export function shellModelCatalog(
  state: Pick<
    RemoteControlSessionShellState,
    'availableModels' | 'providerAvailability'
  >,
): {
  availableModels?: ModelCatalog;
  providerAvailability?: RemoteControlChatProviderAvailability;
} {
  return {
    availableModels: state.availableModels,
    providerAvailability: state.providerAvailability,
  };
}

export function referenceChatForTarget(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string | undefined,
): RemoteControlChatSummaryEntity | undefined {
  return state.chatSummaries
    .filter(
      (chat) =>
        chat.scope === 'worktree' &&
        chat.workspaceLocalId === workspaceLocalId &&
        (!worktreeLocalId || chat.worktreeLocalId === worktreeLocalId),
    )
    .slice()
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b.lastMessageAt ?? b.createdAt ?? '').localeCompare(
        a.lastMessageAt ?? a.createdAt ?? '',
      );
    })[0];
}

export function newTaskWorktrees(
  state: Pick<RemoteControlSessionShellState, 'worktrees'>,
  workspaceLocalId: string | undefined,
): RemoteControlWorktreeEntity[] {
  return state.worktrees
    .filter(
      (worktree) =>
        worktree.workspaceLocalId === workspaceLocalId &&
        worktree.hidden !== true,
    )
    .slice()
    .sort((a, b) => {
      const byOrder =
        (a.order ?? Number.MAX_SAFE_INTEGER) -
        (b.order ?? Number.MAX_SAFE_INTEGER);
      return byOrder !== 0
        ? byOrder
        : (a.label ?? a.branch).localeCompare(b.label ?? b.branch) ||
            a.localId.localeCompare(b.localId);
    });
}

export function newTaskControlSources(
  state: RemoteControlSessionShellState,
  {
    workspaceLocalId,
    baseWorktreeId,
    isCowork,
    targetIsCloud,
  }: {
    readonly workspaceLocalId: string;
    readonly baseWorktreeId: string;
    readonly isCowork: boolean;
    readonly targetIsCloud: boolean;
  },
): Pick<
  NewTaskComposerControlsInput,
  | 'referenceChat'
  | 'coworkReferenceChat'
  | 'controlsWorktree'
  | 'carrierCatalog'
  | 'shellCatalog'
> {
  const editorCatalogWorktreeId =
    baseWorktreeId || newTaskWorktrees(state, workspaceLocalId)[0]?.localId;
  const referenceChat = referenceChatForTarget(
    state,
    workspaceLocalId,
    editorCatalogWorktreeId,
  );
  const coworkReferenceChat = isCowork
    ? coworkReferenceChatFor(state, workspaceLocalId)
    : undefined;
  const controlsWorktree = state.worktrees.find(
    (worktree) =>
      worktree.workspaceLocalId === workspaceLocalId &&
      worktree.hidden !== true &&
      worktree.localId === editorCatalogWorktreeId,
  );
  return {
    ...(referenceChat === undefined ? {} : { referenceChat }),
    ...(coworkReferenceChat === undefined ? {} : { coworkReferenceChat }),
    ...(controlsWorktree === undefined ? {} : { controlsWorktree }),
    carrierCatalog: carrierModelCatalog(state, targetIsCloud),
    shellCatalog: shellModelCatalog(state),
  };
}

export interface NewTaskComposerControls extends NewTaskModelCatalog {
  readonly effectiveModel: string | undefined;
  readonly selectedModelOption: ModelCatalogOption | undefined;
  readonly executionHarness: AgentExecutionHarness | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: RemoteControlChatAgentProviderType | undefined;
  readonly thinkingProviderHint: ChatThinkingProviderHint | undefined;
  readonly modelRoutingSupported: boolean;
  readonly thinkingLevel: ThinkingLevel;
  readonly effectiveThinkingLevels: readonly ThinkingLevel[];
  readonly submittedThinkingLevel: ThinkingLevel | undefined;
  readonly planMode: boolean;
  readonly cloudFastModeSupported: boolean;
  readonly fastMode: boolean;
  readonly effectivePluginSelections:
    | RemoteControlChatTabPluginSelections
    | undefined;
  readonly submittedPluginSelections:
    | RemoteControlChatTabPluginSelections
    | undefined;
}

function providerTypeOf(
  value: string | undefined,
): RemoteControlChatAgentProviderType | undefined {
  return value === 'claude' || value === 'codex' || value === 'ollama'
    ? value
    : undefined;
}

export function thinkingLevelOf(
  value: RemoteControlChatThinkingLevel | undefined,
  supportedLevels?: readonly ThinkingLevel[],
): ThinkingLevel {
  if (supportedLevels !== undefined) {
    return clampModelThinkingLevel(value ?? 'high', supportedLevels);
  }
  if (value === 'low') return 'low';
  if (
    value === 'off' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max' ||
    value === 'ultra'
  ) {
    return value;
  }
  return 'high';
}

export function resolveNewTaskComposerControls(
  input: NewTaskComposerControlsInput,
): NewTaskComposerControls {
  const {
    isCowork,
    targetIsCloud,
    referenceChat,
    coworkReferenceChat,
    controlsWorktree,
    carrierCatalog,
  } = input;
  const shellFallbackModels = targetIsCloud
    ? input.shellCatalog.availableModels
    : undefined;
  const shellFallbackProviders = targetIsCloud
    ? input.shellCatalog.providerAvailability
    : undefined;
  const borrowedModels = isCowork
    ? (coworkReferenceChat?.availableModels ??
      carrierCatalog.availableModels ??
      shellFallbackModels)
    : (referenceChat?.availableModels ??
      controlsWorktree?.availableModels ??
      (targetIsCloud ? carrierCatalog.availableModels : undefined) ??
      shellFallbackModels);
  const availableModels = input.catalogPending
    ? []
    : borrowedModels && withoutPersistent(borrowedModels);
  const providerAvailability = isCowork
    ? (coworkReferenceChat?.providerAvailability ??
      carrierCatalog.providerAvailability ??
      shellFallbackProviders)
    : (referenceChat?.providerAvailability ??
      controlsWorktree?.providerAvailability ??
      (targetIsCloud ? carrierCatalog.providerAvailability : undefined) ??
      shellFallbackProviders);
  const planMode = input.hasWorktreeCreationAffordances
    ? (input.planModeOverride ?? referenceChat?.planMode ?? false)
    : false;
  const { selectedModel } = input;
  const projectDefault =
    targetIsCloud && !input.isGuest
      ? availableModels?.find(
          (option) =>
            option.id === input.projectDefaultModel &&
            option.libraryEligibility !== 'locked',
        )?.id
      : undefined;
  const referenceModel =
    projectDefault ??
    (isCowork ? coworkReferenceChat?.model : referenceChat?.model);
  const pickedOption =
    selectedModel === undefined
      ? undefined
      : availableModels?.find((option) => option.id === selectedModel);
  const useCloudDefaultModel =
    targetIsCloud &&
    (selectedModel === undefined
      ? input.isGuest ||
        input.catalogPending ||
        availableModels?.find((option) => option.id === referenceModel)
          ?.libraryEligibility === 'locked'
      : availableModels !== undefined &&
        (pickedOption === undefined ||
          pickedOption.libraryEligibility === 'locked'));
  const effectiveModel = useCloudDefaultModel
    ? availableModels?.find((option) => option.isDefault === true)?.id
    : (selectedModel ?? referenceModel);
  const pickedHarness =
    selectedModel !== undefined && selectedModel === effectiveModel
      ? input.selectedHarness
      : undefined;
  const metadata = resolveModelSelectionMetadata({
    catalog: availableModels,
    selection: effectiveModel,
    executionHarness: pickedHarness,
    providerHint: providerTypeOf(
      isCowork
        ? coworkReferenceChat?.providerType
        : referenceChat?.providerType,
    ),
  });
  const catalogModelOption = metadata.modelRow;
  const selectedModelOption = metadata.metadataRow;
  const resolvedHarness = metadata.executionHarness;
  const executionHarness =
    !targetIsCloud &&
    resolvedHarness !==
      (catalogModelOption?.harness ??
        catalogModelOption?.provider ??
        metadata.agentRow?.harness ??
        metadata.agentRow?.provider)
      ? resolvedHarness
      : undefined;
  const cloudFastModeSupported =
    input.cloudWorkspace && selectedModelOption?.supportsFastMode === true;
  const providerType = resolveModelOptionProviderType(
    selectedModelOption,
    providerTypeOf(
      isCowork
        ? coworkReferenceChat?.providerType
        : referenceChat?.providerType,
    ),
  );
  const thinkingProviderHint =
    selectedModelOption?.harness ??
    selectedModelOption?.provider ??
    providerType;
  const effectiveThinkingLevels = metadata.thinkingLevels;
  const thinkingLevel =
    input.thinkingLevelOverride ??
    (isCowork
      ? 'off'
      : thinkingLevelOf(referenceChat?.thinkingLevel, effectiveThinkingLevels));
  const submittedThinkingCandidate = isCowork
    ? input.thinkingLevelOverride
    : (input.thinkingLevelOverride ?? referenceChat?.thinkingLevel ?? 'high');
  const submittedThinkingLevel =
    submittedThinkingCandidate === undefined ||
    effectiveThinkingLevels.length === 0
      ? undefined
      : clampModelThinkingLevel(
          submittedThinkingCandidate,
          effectiveThinkingLevels,
        );
  const fastMode =
    input.cloudWorkspace && !cloudFastModeSupported
      ? false
      : (input.fastModeOverride ?? referenceChat?.fastMode ?? false);
  const effectivePluginSelections = isCowork
    ? undefined
    : input.cloudDefaults
      ? (input.pluginSelections ?? input.cloudDefaultPluginSelections)
      : (input.pluginSelections ?? referenceChat?.pluginSelectionsDetail);
  const submittedPluginSelections =
    input.cloudDefaults && !isCowork
      ? input.pluginSelections
      : effectivePluginSelections;
  return {
    availableModels,
    providerAvailability,
    effectiveModel,
    selectedModelOption,
    executionHarness,
    modelLabel:
      selectedModelOption?.label ??
      (isCowork ? coworkReferenceChat?.modelLabel : referenceChat?.modelLabel),
    providerType,
    thinkingProviderHint,
    modelRoutingSupported:
      targetIsCloud ||
      referenceChat?.modelRoutingSupported === true ||
      controlsWorktree?.modelRoutingSupported === true,
    thinkingLevel,
    effectiveThinkingLevels,
    submittedThinkingLevel,
    planMode,
    cloudFastModeSupported,
    fastMode,
    effectivePluginSelections,
    submittedPluginSelections,
  };
}

export function newTaskChatInputControls(
  controls: NewTaskComposerControls,
  cloudWorkspace: boolean,
): ComposerControlsData {
  return {
    availableModels: controls.availableModels,
    providerAvailability: controls.providerAvailability,
    model: controls.effectiveModel,
    modelLabel: controls.modelLabel,
    providerType: controls.providerType,
    thinkingProviderHint: controls.thinkingProviderHint,
    thinkingLevel: controls.thinkingLevel,
    pluginSelections: controls.effectivePluginSelections,
    planMode: controls.planMode,
    fastMode:
      controls.cloudFastModeSupported || controls.providerType === 'codex'
        ? controls.fastMode
        : undefined,
    fastModeSupported: cloudWorkspace
      ? controls.cloudFastModeSupported
      : undefined,
  };
}

export interface NewTaskComposerContext extends Omit<
  ComposerPlaceholderInput,
  'planMode' | 'runningTurn'
> {
  readonly commandsDisabled: boolean;
  readonly autoSelected: boolean;
}

export function newTaskComposerView(
  input: NewTaskComposerControlsInput,
  context: NewTaskComposerContext,
): ComposerControlsView {
  const controls = resolveNewTaskComposerControls(input);
  return resolveComposerControlsView({
    isGuest: input.isGuest,
    availableModels: controls.availableModels,
    model: controls.effectiveModel,
    modelLabel: controls.modelLabel,
    providerType: controls.providerType,
    thinkingProviderHint: controls.thinkingProviderHint,
    capturedHarness: undefined,
    thinkingLevel: controls.thinkingLevel,
    thinkingDefaultSelected: false,
    canSelectModel: true,
    commandsDisabled: context.commandsDisabled,
    autoSelected: context.autoSelected,
    pluginSelections: controls.effectivePluginSelections,
    queuedWhileReconnecting: context.queuedWhileReconnecting,
    planMode: controls.planMode,
    runningTurn: undefined,
    placeholderOverride: context.placeholderOverride,
    commandsAvailable: context.commandsAvailable,
    fileMentionsAvailable: context.fileMentionsAvailable,
    phone: context.phone,
  });
}
