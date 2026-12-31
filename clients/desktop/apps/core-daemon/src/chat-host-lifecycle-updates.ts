import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import { isFileDiffContextShape } from '@canopy/core-runtime/review';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import { codexSpeedFastMode, isCodexSpeed } from '@canopy/protocol/codex-speed';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { normalizeChatTabPluginSelections } from '@canopy/core-runtime/node/preferences/domain';
import { getProviderForModel } from './chat-repository-port';

/**
 * The `core.chat.update` actions CAN-9199 S28 adds to the daemon chat host
 * (`chat-host-lifecycle.ts`), as pure chat state commits that match the
 * desktop core's `ChatStateService`:
 *
 * - `chat.patch_tab_settings` for the metadata, plan, thinking and speed
 *   fields whose whole effect is the chat state commit
 *   (`DAEMON_CHAT_PATCH_SERVED_FIELDS`). Every other field, a file ref and
 *   the plan/plugin expectations refuse `details.reason: 'unserved'` and
 *   name the fields: their effects (auto-archive turn ownership, plan
 *   proposals and plan files, plugin auth routes, provider sessions, credit
 *   routing, file roots) live in Electron main. The desktop guards that
 *   answer `rejected` for `approvalMode`, `role` and `autoArchiveTurnId`
 *   answer the same here.
 * - `chat.set_approval_mode`, the desktop's `setApprovalMode` commit.
 * - `chat.reject_plan_implementation_delivery`, the desktop's
 *   `recordTerminalPlanImplementation(..., 'failed', { pendingOnly })`.
 *
 * CAN-9199 B2-B: a live session's view of a changed setting (plan mode,
 * thinking, speed, plugins, approval mode) reaches it through the lifecycle
 * module's `DaemonChatLiveSessions` port; a plugin selection change, whose
 * effect is the live session's tools, refuses without that port.
 */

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
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type MetadataPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];

/**
 * The settings fields the daemon commits. Each is a plain tab field the
 * desktop's `patchTabSettings` writes as sent, with no effect outside the
 * commit for a local caller.
 */
export const DAEMON_CHAT_PATCH_SERVED_FIELDS = [
  'attentionDismissedAt',
  'codexFastModeEnabled',
  'customTitle',
  'deferredToolsAllowed',
  'description',
  'fileDiffContext',
  'fileViewMode',
  'interfaceMode',
  'modelConfig',
  'pinned',
  'planMode',
  'pluginSelections',
  'proposalMode',
  'selectedRepoId',
  'thinkingLevel',
  'title',
  'unread',
] as const;

const SERVED_FIELDS: ReadonlySet<string> = new Set(
  DAEMON_CHAT_PATCH_SERVED_FIELDS,
);

/** The desktop's rejected reasons for main-owned metadata, verbatim. */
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

/** The desktop's file diff context check (`isFileDiffContext`). */
function isFileDiffContext(value: unknown): value is FileDiffContext {
  return isFileDiffContextShape(value);
}

/** Bound on a free-text field, as the desktop's command validation. */
const MAX_TEXT_LENGTH = 512 * 1024;

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/**
 * The desktop's guards on main-owned metadata, in its order. A trusted
 * caller can reach them past the wire schema; the answer is `rejected`.
 */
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

/** The patch's fields and expectations whose effects live in Electron main. */
export function unservedPatchFields(action: PatchTabSettingsAction): string[] {
  const guarded = new Set(['approvalMode', 'role', 'autoArchiveTurnId']);
  return [
    ...Object.keys(action.patch)
      .filter((key) => !SERVED_FIELDS.has(key) && !guarded.has(key))
      .sort()
      .map((key) => `action.patch.${key}`),
    ...(
      [
        'fileRef',
        'expectedPendingPlanExitRequestId',
        'expectedTrackedPlanRevision',
        'expectedPluginSelections',
      ] as const
    )
      .filter((field) => action[field] !== undefined)
      .map((field) => `action.${field}`),
  ];
}

/** Returns the reason a served patch is invalid, or undefined. */
export function invalidPatchReason(
  action: PatchTabSettingsAction,
): string | undefined {
  const { patch } = action;
  // As the desktop's command validation: a title is a non-empty bounded
  // string, a description may be empty.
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
  if (
    patch.thinkingLevel !== undefined &&
    !isThinkingLevel(patch.thinkingLevel)
  )
    return 'action.patch.thinkingLevel is unsupported.';
  const config = patch.modelConfig;
  if (config) {
    if (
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

/**
 * The served patch as the desktop commits it for a local caller: the fields
 * as sent, and a set custom title (or a cleared one over a set title)
 * closes the automatic title.
 */
export function patchMutation(
  tab: PersistedTab,
  action: PatchTabSettingsAction,
): ChatMutation {
  const { patch } = action;
  const closesTitle =
    Boolean(patch.customTitle?.trim()) ||
    (patch.customTitle === null && Boolean(tab.customTitle?.trim()));
  const fileDiffContext = patch.fileDiffContext;
  // Each served field, copied by name: a field outside the served set never
  // reaches the commit, whatever the caller sent.
  const metadata: MetadataPatch = {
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
      pluginSelections: normalizeChatTabPluginSelections(
        patch.pluginSelections,
      ),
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
    ...(patch.title !== undefined && { title: patch.title }),
    ...(patch.unread !== undefined && { unread: patch.unread }),
    ...(closesTitle && { automaticTitleState: 'closed' }),
  };
  return { type: 'tab.metadata_patched', tabId: action.tabId, patch: metadata };
}

/** A validated model config with its thinking level narrowed. */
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

/**
 * The desktop's `recordTerminalPlanImplementation` for a failed delivery
 * with `pendingOnly`: it settles only the exact managed-terminal attempt
 * that is still starting, and never ends a newer turn. `matched` reports
 * whether the attempt was found.
 */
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
      // `pendingOnly` admits only the starting attempt as the active turn,
      // so the end never reaches a newer turn.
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
