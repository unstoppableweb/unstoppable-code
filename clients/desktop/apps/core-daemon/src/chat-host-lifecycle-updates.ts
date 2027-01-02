import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { hasChatPersistentEffort } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import { isFileDiffContextShape } from '@canopy/core-runtime/review';
import {
  CORE_CHAT_INITIAL_TITLE_CLOSED,
  CORE_CHAT_INSTRUCTIONS_CLOSED,
  CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import { codexSpeedFastMode, isCodexSpeed } from '@canopy/protocol/codex-speed';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { normalizePluginSelectionTombstones } from '@canopy/core-runtime/node/workspace/plugin-selection-tombstones';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import { readHeldSettings } from './chat-host-lifecycle-settings';
import {
  getProviderForModel,
  isChatTabPluginSelections,
} from './chat-repository-port';

type UpdateParams = CanopyInstructionParams<'core.chat.update'>;
type UpdateAction = UpdateParams['action'];
export type PatchTabSettingsAction = Extract<
  UpdateAction,
  { type: 'chat.patch_tab_settings' }
>;
export type RejectPlanDeliveryAction = Extract<
  UpdateAction,
  { type: 'chat.reject_plan_implementation_delivery' }
>;
export type CommitInitialTitleAction = Extract<
  UpdateAction,
  { type: 'chat.commit_initial_title' }
>;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type MetadataPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];

export const DAEMON_CHAT_PATCH_SERVED_FIELDS = [
  'agentArtifactCarryByTurn',
  'aiCreditsRouting',
  'attentionDismissedAt',
  'autoArchive',
  'billingExplicitlyChosen',
  'codexFastModeEnabled',
  'customTitle',
  'deferredToolsAllowed',
  'description',
  'disabledGlobalPluginSelections',
  'fileDiffContext',
  'fileViewMode',
  'globalInstructionsSnapshot',
  'hasOutstandingProposal',
  'interfaceMode',
  'latestRevisionNumber',
  'model',
  'modelConfig',
  'modelExplicitlyChosen',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'pendingRevertAttachmentPath',
  'pendingSystemInstructions',
  'pinned',
  'planMode',
  'pluginSelections',
  'proposalMode',
  'providerType',
  'scheduledSendDraft',
  'sdkSessionId',
  'selectedRepoId',
  'sharedRun',
  'subscriptionBillingOverride',
  'thinkingLevel',
  'title',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'trackedPlanSource',
  'unread',
] as const;

const SERVED_FIELDS: ReadonlySet<string> = new Set(
  DAEMON_CHAT_PATCH_SERVED_FIELDS,
);

export const REASON_APPROVAL_MODE_PATCH =
  'Approval mode changes only through chat.set_approval_mode.';
export const REASON_ROLE_PATCH =
  'The Primary chat role is main-owned metadata.';
export const REASON_AUTO_ARCHIVE_OWNER_PATCH =
  'Main records the turn that owns the auto-archive marker.';
export const DAEMON_CHAT_PATCH_GUARD_REASONS = [
  REASON_APPROVAL_MODE_PATCH,
  REASON_ROLE_PATCH,
  REASON_AUTO_ARCHIVE_OWNER_PATCH,
] as const;

type FileDiffContext = NonNullable<MetadataPatch['fileDiffContext']>;

function isFileDiffContext(value: unknown): value is FileDiffContext {
  return isFileDiffContextShape(value);
}

export const REASON_PLUGIN_SESSION_CHANGED =
  'Chat changed while tools were being updated';

function comparesSession(patch: PatchTabSettingsAction['patch']): boolean {
  return (
    patch.pluginSelections !== undefined &&
    typeof patch.sdkSessionId === 'string'
  );
}

export function pluginSessionChanged(
  tab: Pick<PersistedTab, 'sdkSessionId'>,
  { patch }: PatchTabSettingsAction,
): boolean {
  return comparesSession(patch) && tab.sdkSessionId !== patch.sdkSessionId;
}

const MAX_TEXT_LENGTH = 512 * 1024;

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function mainOwnedPatchReason(
  action: PatchTabSettingsAction,
): string | undefined {
  const patch: object = action.patch;
  if (hasOwn(patch, 'approvalMode')) return REASON_APPROVAL_MODE_PATCH;
  if (hasOwn(patch, 'role')) return REASON_ROLE_PATCH;
  if (hasOwn(patch, 'autoArchiveTurnId'))
    return REASON_AUTO_ARCHIVE_OWNER_PATCH;
  return undefined;
}

export function unservedPatchFields(action: PatchTabSettingsAction): string[] {
  const guarded = new Set(['approvalMode', 'role', 'autoArchiveTurnId']);
  return [
    ...Object.entries(action.patch)
      .filter(
        ([key, value]) =>
          !SERVED_FIELDS.has(key) &&
          !guarded.has(key) &&
          (key !== 'modelSelectionMode' || value === 'auto'),
      )
      .map(([key]) => key)
      .sort()
      .map((key) => `action.patch.${key}`),
  ];
}

export function invalidPatchReason(
  action: PatchTabSettingsAction,
): string | undefined {
  const { patch } = action;
  if (
    action.appendedSystemInstruction !== undefined &&
    (Object.keys(patch).length > 0 || action.fileRef !== undefined)
  )
    return 'action.appendedSystemInstruction must be the only change.';
  if (action.expectedPluginSelections !== undefined) {
    if (!isChatTabPluginSelections(action.expectedPluginSelections))
      return 'command.expectedPluginSelections is malformed.';
    if (
      patch.pluginSelections !== undefined &&
      !isChatTabPluginSelections(patch.pluginSelections)
    )
      return 'command.patch.pluginSelections is malformed.';
  }
  if (
    patch.title !== undefined &&
    (patch.title.length === 0 || patch.title.length > MAX_TEXT_LENGTH)
  )
    return 'action.patch.title must be a bounded string.';
  if (
    patch.description !== undefined &&
    patch.description.length > MAX_TEXT_LENGTH
  )
    return 'action.patch.description must be a bounded string.';
  if (
    patch.fileDiffContext !== undefined &&
    !isFileDiffContext(patch.fileDiffContext)
  )
    return 'action.patch.fileDiffContext is invalid.';
  const choosesPersistent = hasChatPersistentEffort(patch);
  if (
    !choosesPersistent &&
    patch.thinkingLevel !== undefined &&
    !isThinkingLevel(patch.thinkingLevel)
  )
    return 'action.patch.thinkingLevel is unsupported.';
  if (
    patch.disabledGlobalPluginSelections !== undefined &&
    patch.disabledGlobalPluginSelections !== null &&
    (typeof patch.disabledGlobalPluginSelections !== 'object' ||
      Array.isArray(patch.disabledGlobalPluginSelections))
  )
    return 'action.patch.disabledGlobalPluginSelections is invalid.';
  const held = readHeldSettings(patch);
  if (held.invalid !== undefined) return held.invalid;
  const config = patch.modelConfig;
  if (config) {
    if (
      !choosesPersistent &&
      config.thinkingLevel !== undefined &&
      config.thinkingLevel !== null &&
      !isThinkingLevel(config.thinkingLevel)
    )
      return 'action.patch.modelConfig.thinkingLevel is unsupported.';
    if (config.speed !== undefined && !isCodexSpeed(config.speed))
      return 'action.patch.modelConfig.speed is unsupported.';
    if (
      config.speed !== undefined &&
      typeof config.fastMode === 'boolean' &&
      config.fastMode !== codexSpeedFastMode(config.speed)
    )
      return 'action.patch.modelConfig.fastMode contradicts action.patch.modelConfig.speed.';
  }
  return undefined;
}

const REASON_INSTRUCTIONS_FULL =
  'This chat already has as many waiting instructions as it can hold.';

export function appendInstructionMutations(
  tab: PersistedTab,
  instruction: NonNullable<PatchTabSettingsAction['appendedSystemInstruction']>,
): ChatMutation[] | string {
  if (tab.readOnly === true || tab.kind === 'file')
    return CORE_CHAT_INSTRUCTIONS_CLOSED;
  const waiting = tab.pendingSystemInstructions ?? [];
  if (waiting.some(({ id }) => id === instruction.id)) return [];
  if (waiting.length >= CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS)
    return REASON_INSTRUCTIONS_FULL;
  return [
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: { pendingSystemInstructions: [...waiting, instruction] },
    },
  ];
}

export function patchMutation(
  tab: PersistedTab,
  action: PatchTabSettingsAction,
  remote: Pick<
    PersistedTab,
    'pluginSelections' | 'pendingSystemInstructions'
  > = {},
  fileRefPath?: string,
): ChatMutation {
  const { patch } = action;
  const title =
    patch.title ??
    (tab.kind === 'file' && fileRefPath !== undefined
      ? action.fileRef?.relativePath.split('/').pop()
      : undefined);
  const closesTitle =
    Boolean(patch.customTitle?.trim()) ||
    (patch.customTitle === null && Boolean(tab.customTitle?.trim()));
  const fileDiffContext = patch.fileDiffContext;
  const choosesEffort =
    patch.modelConfig?.thinkingLevel !== undefined &&
    patch.modelConfig.thinkingLevel !== null &&
    tab.defaultStampModel !== undefined &&
    !tab.modelExplicitlyChosen;
  const held = readHeldSettings(patch);
  const metadata: MetadataPatch = {
    ...(held.invalid === undefined && held.fields),
    ...(patch.attentionDismissedAt !== undefined && {
      attentionDismissedAt: patch.attentionDismissedAt,
    }),
    ...(patch.codexFastModeEnabled !== undefined && {
      codexFastModeEnabled: patch.codexFastModeEnabled,
    }),
    ...(patch.customTitle !== undefined && {
      customTitle: patch.customTitle,
    }),
    ...(patch.deferredToolsAllowed !== undefined && {
      deferredToolsAllowed: patch.deferredToolsAllowed,
    }),
    ...(patch.description !== undefined && {
      description: patch.description,
    }),
    ...(fileDiffContext !== undefined &&
      isFileDiffContext(fileDiffContext) && { fileDiffContext }),
    ...(fileRefPath !== undefined && { filePath: fileRefPath }),
    ...(patch.fileViewMode !== undefined && {
      fileViewMode: patch.fileViewMode,
    }),
    ...(patch.interfaceMode !== undefined && {
      interfaceMode: patch.interfaceMode,
    }),
    ...(patch.modelConfig !== undefined && {
      modelConfig: servedModelConfig(patch.modelConfig),
    }),
    ...(patch.pinned !== undefined && { pinned: patch.pinned }),
    ...(patch.planMode !== undefined && { planMode: patch.planMode }),
    ...(patch.pluginSelections !== undefined && {
      pluginSelections:
        remote.pluginSelections ??
        desktopSharedPluginSelectionsNormalizer(patch.pluginSelections),
    }),
    ...(patch.disabledGlobalPluginSelections !== undefined && {
      disabledGlobalPluginSelections:
        normalizePluginSelectionTombstones(
          patch.disabledGlobalPluginSelections,
        ) ?? null,
    }),
    ...(patch.proposalMode !== undefined && {
      proposalMode: patch.proposalMode,
    }),
    ...(patch.selectedRepoId !== undefined && {
      selectedRepoId: patch.selectedRepoId,
    }),
    ...(patch.thinkingLevel !== undefined &&
      isThinkingLevel(patch.thinkingLevel) && {
        thinkingLevel: patch.thinkingLevel,
      }),
    ...(choosesEffort && { thinkingLevelExplicit: true }),
    ...(title !== undefined && { title }),
    ...(patch.unread !== undefined && { unread: patch.unread }),
    ...(closesTitle && { automaticTitleState: 'closed' }),
    ...(remote.pendingSystemInstructions !== undefined && {
      pendingSystemInstructions: remote.pendingSystemInstructions,
    }),
  };
  return { type: 'tab.metadata_patched', tabId: action.tabId, patch: metadata };
}

function servedModelConfig(
  config: NonNullable<PatchTabSettingsAction['patch']['modelConfig']>,
): NonNullable<MetadataPatch['modelConfig']> {
  const { thinkingLevel, ...rest } = config;
  return {
    ...rest,
    ...(thinkingLevel !== undefined &&
      isThinkingLevel(thinkingLevel) && { thinkingLevel }),
  };
}

function isTerminalBackedInterfaceMode(
  mode: PersistedTab['interfaceMode'],
): boolean {
  return mode === 'claude-code' || mode === 'auto';
}

export const REASON_INITIAL_TITLE_CLOSED = CORE_CHAT_INITIAL_TITLE_CLOSED;

function hasPlaceholderTitle(title: string | null | undefined): boolean {
  const normalized = (title ?? '').trim().toLowerCase();
  return normalized === '' || normalized === 'new chat';
}

export function initialTitleOpen(
  tab: Pick<
    PersistedTab,
    | 'customTitle'
    | 'description'
    | 'title'
    | 'automaticTitleState'
    | 'kind'
    | 'readOnly'
  >,
): boolean {
  return (
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.automaticTitleState !== 'closed' &&
    !tab.customTitle?.trim() &&
    !tab.description?.trim() &&
    (tab.automaticTitleState === 'pending' || hasPlaceholderTitle(tab.title))
  );
}

export function initialTitleMutations(
  current: ChatState,
  action: CommitInitialTitleAction,
): ChatMutation[] | 'not_found' | 'closed' {
  const description = action.description.trim();
  const live = current.tabsFile.tabs.find(({ id }) => id === action.tabId);
  const archived = live
    ? undefined
    : current.archivesFile.archived.find(
        (entry) => entry.tab.id === action.tabId,
      );
  const tab = live ?? archived?.tab;
  if (!tab) return 'not_found';
  if (!description || !initialTitleOpen(tab)) return 'closed';
  if (live)
    return [
      {
        type: 'tab.metadata_patched',
        tabId: action.tabId,
        patch: { description, automaticTitleState: 'closed' },
      },
    ];
  if (!archived) return 'not_found';
  return [
    {
      type: 'archive.upserted',
      entry: {
        ...archived,
        tab: { ...archived.tab, description, automaticTitleState: 'closed' },
      },
    },
  ];
}

export function rejectPlanDeliveryMutations(
  current: ChatState,
  action: RejectPlanDeliveryAction,
  now: number,
): { matched: boolean; mutations: ChatMutation[] } {
  const none = { matched: false, mutations: [] };
  const tab = current.tabsFile.tabs.find(({ id }) => id === action.chatId);
  const link = tab?.trackedPlanImplementation;
  if (
    !tab ||
    !link ||
    link.userMessageId !== action.userMessageId ||
    link.outcome
  )
    return none;
  const runtime = current.runtimeByChatId[tab.id];
  if (
    runtime?.status !== 'starting' ||
    runtime.activeTurn?.userMessageId !== action.userMessageId ||
    (tab.providerType ??
      (tab.model ? getProviderForModel(tab.model) : 'claude')) !== 'claude' ||
    !isTerminalBackedInterfaceMode(tab.interfaceMode)
  )
    return none;
  return {
    matched: true,
    mutations: [
      {
        type: 'tab.metadata_patched',
        tabId: tab.id,
        patch: {
          turnEnds: withTurnEnd(
            tab.turnEnds,
            action.userMessageId,
            'failed',
            now,
            tab.lastAcceptedUserMessageId,
          ),
        },
      },
      {
        type: 'runtime.patched',
        chatId: tab.id,
        runtime: {
          ...runtime,
          status: 'failed',
          queuedMessageIds: runtime.queuedMessageIds,
          activeTurn: {
            userMessageId: action.userMessageId,
            startedAt: Date.parse(link.startedAt),
          },
          lastActivityAt: now,
        },
      },
    ],
  };
}
