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

/** A model catalog and the provider sign-ins that go with it. */
export interface NewTaskModelCatalog {
  readonly availableModels?: ModelCatalog;
  readonly providerAvailability?: RemoteControlChatProviderAvailability;
}

/** What New Task copies from the chat it starts beside. */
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

/**
 * Everything the New Task composer's model, effort and plugins controls are
 * decided from: the catalogs it can borrow, the chats it starts beside, the
 * project's defaults, and what the visitor has changed.
 */
export interface NewTaskComposerControlsInput {
  readonly projectDefaultModel?: string;
  readonly isGuest: boolean;
  /** A flat destination: it creates a standalone chat. */
  readonly isCowork: boolean;
  readonly targetIsCloud: boolean;
  /** The selected project is a cloud one. */
  readonly cloudWorkspace: boolean;
  readonly hasWorktreeCreationAffordances: boolean;
  readonly referenceChat?: NewTaskReferenceChat;
  readonly coworkReferenceChat?: NewTaskReferenceChat;
  /** The worktree the controls hydrate from, for a code destination. */
  readonly controlsWorktree?: NewTaskModelCatalog & {
    readonly modelRoutingSupported?: true;
  };
  /** Another chat's catalog on the destination's backend. */
  readonly carrierCatalog: NewTaskModelCatalog;
  /** The session's own catalog; offered to cloud destinations only. */
  readonly shellCatalog: NewTaskModelCatalog;
  /** The model the visitor picked. */
  readonly selectedModel?: string;
  readonly selectedHarness?: AgentExecutionHarness;
  readonly thinkingLevelOverride?: ThinkingLevel;
  readonly planModeOverride?: boolean;
  readonly fastModeOverride?: boolean;
  /** The plugins the visitor picked. */
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  /** The destination starts from its project's default plugins (cloud). */
  readonly cloudDefaults: boolean;
  readonly catalogPending?: boolean;
  readonly cloudDefaultPluginSelections?: RemoteControlChatTabPluginSelections;
}

/**
 * Latest cowork chat in the selected workspace. It seeds the composer's model
 * catalog and defaults the same way a code destination seeds from its
 * reference worktree chat — a chatless cowork workspace simply offers no
 * projected catalog, matching the standalone panel before hydration.
 */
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

/**
 * Catalog carried by another chat on the destination's backend.
 *
 * Fresh desktop cowork workspaces can borrow a desktop chat's catalog, and
 * fresh cloud workspaces can borrow a cloud chat's catalog. Native desktop
 * model IDs and Core definition IDs cannot be used interchangeably.
 *
 * Narrowed to the two slices it reads (rather than the whole shell state) so
 * callers can memoize it without the memo being invalidated by every unrelated
 * state update — this runs on the composer's keystroke path.
 */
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

/**
 * SHELL-LEVEL catalog: the session's own, projected by the CLOUD producer from
 * `/api/cloud/models`, which bootstrap fetches independently of workspaces.
 *
 * It exists because a brand-new account has no chat to carry a catalog and the
 * model picker would render empty on the exact first run — which, with
 * background workspace provisioning, is now the normal first-run state rather
 * than an edge case.
 *
 * Because only the cloud leg produces it, callers must offer it to cloud
 * destinations only; a desktop target reading it would be shown Core model ids
 * for a Remote Control task.
 */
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

/**
 * A project's worktrees as New Task lists them: visible ones, in their
 * order, else by label, else by id. The id keeps the first worktree (the
 * draft composer's editor catalog) the same when a listing reorders rows
 * that tie, so the composer is not remounted (CAN-6504).
 */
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

/**
 * Where a destination's controls come from in a shell state: the chats it
 * starts beside, the worktree it hydrates from, and the catalogs it can
 * borrow. New Task reads its own state with this; its first-screen data region
 * reads the state the server's reads make.
 */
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

/** The New Task composer's controls, as it passes them to `ChatInput`. */
export interface NewTaskComposerControls extends NewTaskModelCatalog {
  readonly effectiveModel: string | undefined;
  readonly selectedModelOption: ModelCatalogOption | undefined;
  /** Apply through set_model before sending when the row's default differs. */
  readonly executionHarness: AgentExecutionHarness | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: RemoteControlChatAgentProviderType | undefined;
  readonly thinkingProviderHint: ChatThinkingProviderHint | undefined;
  readonly modelRoutingSupported: boolean;
  readonly thinkingLevel: ThinkingLevel;
  readonly effectiveThinkingLevels: readonly ThinkingLevel[];
  /** The level a send transmits; undefined defers to the chat default. */
  readonly submittedThinkingLevel: ThinkingLevel | undefined;
  readonly planMode: boolean;
  readonly cloudFastModeSupported: boolean;
  readonly fastMode: boolean;
  readonly effectivePluginSelections:
    | RemoteControlChatTabPluginSelections
    | undefined;
  /** Left out of a cloud create when untouched: the server applies defaults. */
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
  // `shellCatalog` is the session's own, produced only by the cloud leg: the
  // wrong fallback for a Remote Control worktree, whose models it would offer
  // Core ids for. So it is offered to cloud targets only.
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
  // Standalone and capability-limited cloud chats cannot enter plan mode.
  const planMode = input.hasWorktreeCreationAffordances
    ? (input.planModeOverride ?? referenceChat?.planMode ?? false)
    : false;
  const { selectedModel } = input;
  // A guest with no pick of its own runs the catalog default rather than a
  // neighbouring chat's model. A pick the catalog no longer offers, or one the
  // owner's library access has since locked, falls back the same way. So does
  // a neighbouring chat's model the library has locked: the server reads any
  // named model as an explicit selection and refuses a locked one.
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
  // Keystone tri-state: absent → provider fallback; [] → chip hidden;
  // non-empty → the row's declared set, verbatim.
  const effectiveThinkingLevels = metadata.thinkingLevels;
  // Cowork chips mirror the standalone composer: display starts at 'off' and
  // an untouched chip submits NO thinking level, deferring to the desktop
  // chat default. Code destinations keep the reference-chat seeding.
  const thinkingLevel =
    input.thinkingLevelOverride ??
    (isCowork
      ? 'off'
      : thinkingLevelOf(referenceChat?.thinkingLevel, effectiveThinkingLevels));
  const submittedThinkingCandidate = isCowork
    ? input.thinkingLevelOverride
    : (input.thinkingLevelOverride ?? referenceChat?.thinkingLevel ?? 'high');
  // Use the same model-aware clamp as the displayed effort control.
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
  // Cloud tasks start from the project defaults. A chat continued from an
  // earlier one keeps that chat's plugins server-side; desktop projects keep
  // seeding from their latest chat.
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

/**
 * New Task's controls as it passes them to `ChatInput`: the composer shows
 * fast mode where the model supports it (or a Codex harness runs it), and a
 * cloud project's per-model Fast support decides the chip.
 */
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

/** What the composer around New Task's controls holds besides their data. */
export interface NewTaskComposerContext extends Omit<
  ComposerPlaceholderInput,
  'planMode' | 'runningTurn'
> {
  readonly commandsDisabled: boolean;
  /** Auto is offered and the visitor chose it. */
  readonly autoSelected: boolean;
}

/**
 * What the New Task composer shows in its model, effort and plugins controls
 * and its placeholder (CAN-3751): its controls, rendered as `ChatInput`
 * renders them.
 */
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
