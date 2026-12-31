import {
  autoTurnOnRefusal,
  modesRefusal,
  planApprovalRefusal,
  REMOTE_PLAN_APPROVAL_REFUSAL,
  type RemoteSettingsModelFacts,
} from '@canopy/core-runtime/node/chat/host/remote/settings-rules';
import { REMOTE_READ_ONLY_CHAT_REFUSAL } from '@canopy/core-runtime/node/chat/host/remote/refusals';
import { hasChatPersistentEffort } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { sameChatStateValue } from '@canopy/core-runtime/node/chat/state/lib/same-chat-state-value';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import type { ApprovedPlan } from './chat-host-lifecycle-settings';
import {
  getProviderForModel,
  inferLegacyExecutionHarness,
  normalizePluginSelections,
  withSavedRemoteSelectionFields,
} from './chat-repository-port';

type PatchTabSettingsAction = Extract<
  CanopyInstructionParams<'core.chat.update'>['action'],
  { type: 'chat.patch_tab_settings' }
>;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];

export type RemoteSettingsDecision =
  | { readonly outcome: 'rejected' | 'conflict'; readonly reason?: string }
  | {
      readonly outcome: 'allowed';
      readonly action: PatchTabSettingsAction;
      readonly pluginSelections?: PersistedTab['pluginSelections'];
      readonly pendingSystemInstructions?: PersistedTab['pendingSystemInstructions'];
    };

export interface DaemonChatPlanInstruction {
  readonly id: string;
  readonly text: string;
}

export type DaemonChatPlanInstructionPort = (
  scope: { readonly projectId: string; readonly worktreeId: string },
  planId: string,
) => Promise<DaemonChatPlanInstruction | null>;

export interface RemotePlanLink {
  readonly planId: string;
  readonly proposed: boolean;
  readonly instruction?: DaemonChatPlanInstruction | null;
}

export function remotePlanLinkOf(
  action: PatchTabSettingsAction,
): string | undefined {
  const { trackedPlanId } = action.patch;
  return action.remoteCaller !== undefined &&
    action.expectedPendingPlanExitRequestId !== undefined &&
    typeof trackedPlanId === 'string'
    ? trackedPlanId
    : undefined;
}

export function withoutRemoteCaller(
  operation: string,
  params: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const { action } = params;
  if (
    operation !== 'core.chat.update' ||
    typeof action !== 'object' ||
    action === null
  )
    return params;
  return {
    ...params,
    action: Object.fromEntries(
      Object.entries(action).filter(([name]) => name !== 'remoteCaller'),
    ),
  };
}

export class PersistentEffortWaitsError extends Error {
  override readonly name = 'PersistentEffortWaitsError';
  constructor() {
    super(
      'Wait for the current message action to finish before selecting Persistent.',
    );
  }
}

export const REMOTE_LEGACY_EFFORT_REFUSAL =
  'This chat uses Persistent effort. Update this controller or choose another effort on the paired computer.';
export const REMOTE_PLAN_LINK_REFUSAL =
  "Another computer can't change this chat's plan proposal or link it to a plan this chat didn't propose.";
export const REMOTE_SESSION_REFUSAL =
  "Another computer can't change which provider session this chat resumes.";
export const REMOTE_SNAPSHOT_REFUSAL =
  "Another computer can't change the instructions this chat's session started with.";
export const REMOTE_INSTRUCTIONS_REFUSAL =
  "Another computer can't change this chat's system instructions.";
export const REMOTE_UNGUARDED_PLAN_REFUSAL =
  'Approve or dismiss this plan on the computer that runs it.';

const MODEL_FACTS: RemoteSettingsModelFacts = {
  providerForModel: getProviderForModel,
  legacyHarness: inferLegacyExecutionHarness,
  autoSpeedRefusal: (speed) =>
    speed === 'ultrafast'
      ? 'Ultra fast needs a specific model. Choose a model that offers Ultra fast, or choose Regular or Fast.'
      : null,
};

const rejected = (reason: string): RemoteSettingsDecision => ({
  outcome: 'rejected',
  reason,
});

function sameInstructions(
  sent: readonly unknown[],
  saved: readonly { readonly id: string; readonly text: string }[],
): boolean {
  return (
    sent.length === saved.length &&
    saved.every(({ id, text }, index) => {
      const entry = sent[index];
      return (
        typeof entry === 'object' &&
        entry !== null &&
        'id' in entry &&
        'text' in entry &&
        entry.id === id &&
        entry.text === text
      );
    })
  );
}

function planWorkflowStarted(
  tab: PersistedTab,
  patch: PatchTabSettingsAction['patch'],
  approved: ApprovedPlan | undefined,
): boolean {
  const plan = approved?.plan;
  return (
    tab.trackedPlanId !== undefined &&
    approved?.planId === tab.trackedPlanId &&
    (patch.trackedPlanId === undefined ||
      patch.trackedPlanId === tab.trackedPlanId) &&
    plan?.reviewStatus === 'approved' &&
    plan.linkedExecutionIds.length > 0
  );
}

const approvedBefore = (tab: PersistedTab): boolean =>
  tab.trackedPlanReviewStatus === 'approved' &&
  !tab.pendingPlanExit &&
  !tab.pendingPlanExitRequestId;

export function remotePlanStartOf(
  tab: PersistedTab,
  action: PatchTabSettingsAction,
  approved: ApprovedPlan | undefined,
): { readonly planId: string; readonly revisionNumber: number } | undefined {
  const { patch, remoteCaller, expectedPendingPlanExitRequestId } = action;
  const { trackedPlanId: planId, latestRevisionNumber: revisionNumber } = tab;
  return remoteCaller !== undefined &&
    patch.trackedPlanReviewStatus === 'approved' &&
    patch.latestRevisionNumber === undefined &&
    (patch.trackedPlanId === undefined || patch.trackedPlanId === planId) &&
    expectedPendingPlanExitRequestId !== undefined &&
    tab.trackedPlanReviewStatus === 'pending' &&
    planId !== undefined &&
    revisionNumber !== undefined &&
    approved?.planId === planId &&
    approved.plan?.reviewStatus === 'pending'
    ? { planId, revisionNumber }
    : undefined;
}

function approvesPlanNothingStarts(
  tab: PersistedTab,
  action: PatchTabSettingsAction,
  approved: ApprovedPlan | undefined,
): boolean {
  const { patch, expectedPendingPlanExitRequestId } = action;
  if (patch.trackedPlanReviewStatus === 'approved')
    return (
      !approvedBefore(tab) &&
      !planWorkflowStarted(tab, patch, approved) &&
      (remotePlanStartOf(tab, action, approved) === undefined ||
        planApprovalRefusal(tab, patch) !== null)
    );
  return (
    !tab.trackedPlanId &&
    expectedPendingPlanExitRequestId !== undefined &&
    (patch.pendingPlanExit === null ||
      patch.pendingPlanExitRequestId === null) &&
    patch.planMode === false &&
    patch.trackedPlanReviewStatus !== 'dismissed'
  );
}

export function decideRemoteSettings(
  tab: PersistedTab,
  sent: PatchTabSettingsAction,
  link?: RemotePlanLink,
  approved?: ApprovedPlan,
): RemoteSettingsDecision {
  const { remoteCaller, ...rest } = sent;
  if (remoteCaller === undefined) return { outcome: 'allowed', action: sent };
  const requestId = sent.expectedPendingPlanExitRequestId;
  const { pendingPlanExit: sentExit, ...withoutExit } = sent.patch;
  const action: PatchTabSettingsAction =
    sentExit === null && requestId === undefined
      ? { ...rest, patch: withoutExit }
      : rest;
  const { patch } = action;
  if (action.appendedSystemInstruction !== undefined)
    return rejected(REMOTE_INSTRUCTIONS_REFUSAL);
  if (
    remoteCaller.legacyCodexEffort === true &&
    (patch.modelConfig?.thinkingLevel !== undefined ||
      patch.thinkingLevel !== undefined ||
      patch.modelSelectionMode === 'auto') &&
    hasChatPersistentEffort(tab)
  )
    return rejected(REMOTE_LEGACY_EFFORT_REFUSAL);
  if (patch.modelSelectionMode === 'auto') {
    const reason = autoTurnOnRefusal(tab, MODEL_FACTS);
    if (reason !== null) return rejected(reason);
  }
  const modes = modesRefusal(
    tab,
    patch,
    remoteCaller.terminalRuns === true,
    MODEL_FACTS,
  );
  if (modes !== null) return rejected(modes);
  if (
    patch.sdkSessionId !== undefined &&
    (patch.sdkSessionId ?? undefined) !== tab.sdkSessionId
  )
    return rejected(REMOTE_SESSION_REFUSAL);
  if (
    patch.globalInstructionsSnapshot !== undefined &&
    patch.globalInstructionsSnapshot !== tab.globalInstructionsSnapshot
  )
    return rejected(REMOTE_SNAPSHOT_REFUSAL);
  if (requestId !== undefined) {
    if (tab.readOnly === true) return rejected(REMOTE_READ_ONLY_CHAT_REFUSAL);
    if (tab.pendingPlanExitRequestId !== requestId || !tab.pendingPlanExit)
      return { outcome: 'conflict' };
  }
  if (approvesPlanNothingStarts(tab, { ...action, remoteCaller }, approved))
    return rejected(REMOTE_PLAN_APPROVAL_REFUSAL);
  const linked = remotePlanLinkOf(sent);
  const accepted =
    linked !== undefined &&
    (linked === tab.trackedPlanId ||
      (link?.planId === linked && link.proposed));
  if (
    typeof patch.trackedPlanId === 'string' &&
    patch.trackedPlanId !== tab.trackedPlanId &&
    !accepted
  )
    return rejected(REMOTE_PLAN_LINK_REFUSAL);
  const pendingRequest = patch.pendingPlanExitRequestId;
  if (
    requestId === undefined &&
    ((pendingRequest !== undefined &&
      (pendingRequest ?? undefined) !== tab.pendingPlanExitRequestId) ||
      (patch.pendingPlanExit !== undefined &&
        !sameChatStateValue(
          patch.pendingPlanExit ?? undefined,
          tab.pendingPlanExit,
        )))
  )
    return rejected(REMOTE_UNGUARDED_PLAN_REFUSAL);
  if (
    !accepted &&
    patch.pendingSystemInstructions !== undefined &&
    !sameInstructions(
      patch.pendingSystemInstructions ?? [],
      tab.pendingSystemInstructions ?? [],
    )
  )
    return rejected(REMOTE_INSTRUCTIONS_REFUSAL);
  if (remoteCaller.oneWindow === true && requestId !== undefined) {
    const reason = planApprovalRefusal(tab, patch);
    if (reason !== null) return rejected(reason);
    if (tab.trackedPlanReviewStatus !== 'pending')
      return { outcome: 'conflict' };
  }
  const { pendingSystemInstructions: _sent, ...withoutInstructions } = patch;
  void _sent;
  const instruction = link?.instruction;
  return {
    outcome: 'allowed',
    action: accepted ? { ...action, patch: withoutInstructions } : action,
    ...(accepted &&
      instruction && {
        pendingSystemInstructions: [
          ...(tab.pendingSystemInstructions ?? []).filter(
            ({ id }) => id !== instruction.id,
          ),
          { id: instruction.id, text: instruction.text },
        ],
      }),
    ...(patch.pluginSelections !== undefined && {
      pluginSelections: withSavedRemoteSelectionFields(
        normalizePluginSelections(patch.pluginSelections),
        tab.pluginSelections,
      ),
    }),
  };
}
