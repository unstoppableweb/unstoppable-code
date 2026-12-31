import { autoArchiveOwnerPatch } from '@canopy/core-runtime/node/chat/state/services/chat-turn-handoff-commit';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { sameChatStateValue } from '@canopy/core-runtime/node/chat/state/lib/same-chat-state-value';
import {
  createPlanEngine,
  trackedPlansFileUnder,
} from '@canopy/core-runtime/node/plans';
import {
  normalizeAgentArtifactCarryByTurn,
  serializeAgentArtifactReceipt,
} from '@canopy/protocol/agent-artifacts';
import {
  CoreChatAiCreditsRoutingSchema,
  CoreChatPendingSystemInstructionsSchema,
  CoreChatSharedRunSchema,
  CoreChatTrackedPlanReviewStatusSchema,
  CoreChatTrackedPlanSourceSchema,
  isPlanProposal,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';

type PatchTabSettingsAction = Extract<
  CanopyInstructionParams<'core.chat.update'>['action'],
  { type: 'chat.patch_tab_settings' }
>;
type Patch = PatchTabSettingsAction['patch'];
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatRuntime = ChatState['runtimeByChatId'][string];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type MetadataPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

const MAX_TEXT_LENGTH = 512 * 1024;
const MAX_RECEIPTS_PER_TURN = 1_000;

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const LATE_REVISION_SOURCES: ReadonlySet<unknown> = new Set([
  'codex',
  'cursor',
  'antigravity',
]);

const PERSISTENT_BASIS_FIELDS = [
  'aiCreditsRouting',
  'model',
  'modelSelectionMode',
  'providerType',
  'subscriptionBillingOverride',
] as const;

export function changesPersistentBasis(patch: Patch): boolean {
  return (
    patch.modelConfig?.thinkingLevel === undefined &&
    PERSISTENT_BASIS_FIELDS.some((field) => patch[field] !== undefined)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedText(value: string): boolean {
  return value.length > 0 && value.length <= MAX_TEXT_LENGTH;
}

function readArtifactCarry(
  value: unknown,
): NonNullable<MetadataPatch['agentArtifactCarryByTurn']> | null | undefined {
  if (!isRecord(value)) return undefined;
  for (const turn of Object.values(value)) {
    if (!Array.isArray(turn) || turn.length > MAX_RECEIPTS_PER_TURN)
      return undefined;
    const receipts: readonly unknown[] = turn;
    for (const receipt of receipts) {
      const read = serializeAgentArtifactReceipt(receipt);
      if (
        read === null ||
        (read.kind !== 'pipeline_run' && read.kind !== 'github_workflow_run') ||
        !sameChatStateValue(read, receipt)
      )
        return undefined;
    }
  }
  return normalizeAgentArtifactCarryByTurn(value) ?? null;
}

export function readHeldSettings(
  patch: Patch,
):
  | { readonly invalid: string }
  | { readonly invalid?: undefined; readonly fields: MetadataPatch } {
  const invalid = (field: string): { invalid: string } => ({
    invalid: `action.patch.${field} is invalid.`,
  });
  const fields: MetadataPatch = {};
  if (patch.model !== undefined) {
    if (!isBoundedText(patch.model)) return invalid('model');
    fields.model = patch.model;
  }
  if (patch.providerType !== undefined)
    fields.providerType = patch.providerType;
  if (patch.modelExplicitlyChosen !== undefined)
    fields.modelExplicitlyChosen = patch.modelExplicitlyChosen;
  if (patch.billingExplicitlyChosen !== undefined)
    fields.billingExplicitlyChosen = patch.billingExplicitlyChosen;
  if (patch.subscriptionBillingOverride !== undefined)
    fields.subscriptionBillingOverride = patch.subscriptionBillingOverride;
  if (patch.aiCreditsRouting === null) fields.aiCreditsRouting = null;
  else if (patch.aiCreditsRouting !== undefined) {
    const read = CoreChatAiCreditsRoutingSchema.safeParse(
      patch.aiCreditsRouting,
    );
    if (!read.success) return invalid('aiCreditsRouting');
    fields.aiCreditsRouting = read.data;
  }
  if (patch.autoArchive !== undefined) fields.autoArchive = patch.autoArchive;
  if (patch.sharedRun === null) fields.sharedRun = null;
  else if (patch.sharedRun !== undefined) {
    const read = CoreChatSharedRunSchema.safeParse(patch.sharedRun);
    if (!read.success) return invalid('sharedRun');
    fields.sharedRun = read.data;
  }
  if (patch.scheduledSendDraft === null) fields.scheduledSendDraft = null;
  else if (patch.scheduledSendDraft !== undefined) {
    if (!isBoundedText(patch.scheduledSendDraft.runAt))
      return invalid('scheduledSendDraft');
    fields.scheduledSendDraft = patch.scheduledSendDraft;
  }
  if (patch.pendingRevertAttachmentPath === null)
    fields.pendingRevertAttachmentPath = null;
  if (patch.sdkSessionId !== undefined) {
    if (patch.sdkSessionId !== null && !isBoundedText(patch.sdkSessionId))
      return invalid('sdkSessionId');
    if (patch.pluginSelections === undefined)
      fields.sdkSessionId = patch.sdkSessionId;
    else if (patch.sdkSessionId === null) return invalid('sdkSessionId');
  }
  if (patch.globalInstructionsSnapshot !== undefined) {
    if (patch.globalInstructionsSnapshot.length > MAX_TEXT_LENGTH)
      return invalid('globalInstructionsSnapshot');
    fields.globalInstructionsSnapshot = patch.globalInstructionsSnapshot;
  }
  if (patch.agentArtifactCarryByTurn === null)
    fields.agentArtifactCarryByTurn = null;
  else if (patch.agentArtifactCarryByTurn !== undefined) {
    const read = readArtifactCarry(patch.agentArtifactCarryByTurn);
    if (read === undefined) return invalid('agentArtifactCarryByTurn');
    fields.agentArtifactCarryByTurn = read;
  }
  if (patch.pendingPlanExit !== undefined) {
    if (patch.pendingPlanExit !== null) return invalid('pendingPlanExit');
    fields.pendingPlanExit = null;
  }
  if (patch.pendingPlanExitRequestId !== undefined) {
    if (patch.pendingPlanExitRequestId !== null)
      return invalid('pendingPlanExitRequestId');
    fields.pendingPlanExitRequestId = null;
  }
  if (patch.trackedPlanId !== undefined)
    fields.trackedPlanId = patch.trackedPlanId;
  if (patch.trackedPlanSource === null) fields.trackedPlanSource = null;
  else if (patch.trackedPlanSource !== undefined) {
    const read = CoreChatTrackedPlanSourceSchema.safeParse(
      patch.trackedPlanSource,
    );
    if (!read.success) return invalid('trackedPlanSource');
    fields.trackedPlanSource = read.data;
  }
  if (patch.trackedPlanReviewStatus === null)
    fields.trackedPlanReviewStatus = null;
  else if (patch.trackedPlanReviewStatus !== undefined) {
    const read = CoreChatTrackedPlanReviewStatusSchema.safeParse(
      patch.trackedPlanReviewStatus,
    );
    if (!read.success) return invalid('trackedPlanReviewStatus');
    fields.trackedPlanReviewStatus = read.data;
  }
  if (patch.hasOutstandingProposal !== undefined)
    fields.hasOutstandingProposal = patch.hasOutstandingProposal;
  if (patch.latestRevisionNumber !== undefined)
    fields.latestRevisionNumber = patch.latestRevisionNumber;
  if (patch.pendingSystemInstructions === null)
    fields.pendingSystemInstructions = null;
  else if (patch.pendingSystemInstructions !== undefined) {
    const read = CoreChatPendingSystemInstructionsSchema.safeParse(
      patch.pendingSystemInstructions,
    );
    if (!read.success) return invalid('pendingSystemInstructions');
    fields.pendingSystemInstructions = read.data;
  }
  return { fields };
}

export function autoArchiveOwnerMutations(
  runtime: ChatRuntime | undefined,
  { tabId, patch }: PatchTabSettingsAction,
): ChatMutation[] {
  return patch.autoArchive === undefined
    ? []
    : [
        {
          type: 'tab.metadata_patched',
          tabId,
          patch: autoArchiveOwnerPatch(patch.autoArchive, runtime?.turn),
        },
      ];
}

export interface DaemonChatTrackedPlan {
  readonly reviewStatus: string;
  readonly linkedExecutionIds: readonly string[];
  readonly latestRevisionNumber: number;
  readonly revisions: readonly {
    readonly revisionNumber: number;
    readonly proposalRequestId?: string;
  }[];
}
export type DaemonChatTrackedPlanReader = (
  scope: ScopeKey,
  planId: string,
) => Promise<DaemonChatTrackedPlan | null>;

export function daemonChatTrackedPlans(
  dataRoot: string,
): DaemonChatTrackedPlanReader {
  const engine = createPlanEngine({
    statePath: ({ projectId, worktreeId }) =>
      trackedPlansFileUnder(dataRoot, projectId, worktreeId),
  });
  return (scope, planId) => engine.get(scope, planId);
}

export interface ApprovedPlan {
  readonly planId: string | undefined;
  readonly plan: DaemonChatTrackedPlan | null;
}

export function approvesPlanRequest({
  patch,
  expectedPendingPlanExitRequestId,
  remoteCaller,
}: PatchTabSettingsAction): boolean {
  return (
    (expectedPendingPlanExitRequestId !== undefined ||
      remoteCaller !== undefined) &&
    patch.trackedPlanReviewStatus === 'approved' &&
    patch.latestRevisionNumber === undefined
  );
}

function proposalRevisionLinked(
  tab: PersistedTab,
  requestId: string,
  approved: ApprovedPlan | undefined,
): boolean {
  const exit = tab.pendingPlanExit;
  if (
    !exit ||
    !LATE_REVISION_SOURCES.has(exit.source) ||
    !isPlanProposal({ reviewMode: exit.reviewMode, source: exit.source })
  )
    return true;
  if (!approved || tab.trackedPlanId === undefined) return false;
  if (approved.planId !== tab.trackedPlanId) return false;
  const revisions = approved.plan?.revisions ?? [];
  if (revisions.every((entry) => entry.proposalRequestId === undefined))
    return true;
  const saved = revisions.find(
    (entry) => entry.proposalRequestId === requestId,
  );
  return (
    saved !== undefined &&
    (tab.latestRevisionNumber ?? 0) >= saved.revisionNumber
  );
}

export function settingsAnswerStale(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  action: PatchTabSettingsAction,
  approved: ApprovedPlan | undefined,
): boolean {
  const { patch } = action;
  const requestId = action.expectedPendingPlanExitRequestId;
  if (requestId !== undefined) {
    if (
      tab.pendingPlanExitRequestId !== requestId ||
      (tab.pendingPlanExit?.source === 'opencode' &&
        runtime?.activeTurn !== undefined)
    )
      return true;
    if (
      approvesPlanRequest(action) &&
      !proposalRevisionLinked(tab, requestId, approved)
    )
      return true;
    const settles =
      patch.pendingPlanExit === null ||
      patch.pendingPlanExitRequestId === null ||
      patch.planMode === false ||
      patch.trackedPlanReviewStatus === 'approved' ||
      patch.trackedPlanReviewStatus === 'dismissed';
    if (
      settles &&
      isPlanProposal({
        ...tab.pendingPlanExit,
        source: tab.pendingPlanExit?.source ?? tab.trackedPlanSource,
      }) &&
      RUNNING_STATUSES.has(runtime?.status ?? 'idle')
    )
      return true;
  }
  const reviewed = action.expectedTrackedPlanRevision;
  if (
    reviewed !== undefined &&
    (reviewed.planId !== tab.trackedPlanId ||
      reviewed.revisionNumber !== tab.latestRevisionNumber)
  )
    return true;
  return (
    action.expectedPluginSelections !== undefined &&
    !sameChatStateValue(
      desktopSharedPluginSelectionsNormalizer(tab.pluginSelections),
      desktopSharedPluginSelectionsNormalizer(action.expectedPluginSelections),
    )
  );
}

export async function withSavedPlanRevision(
  action: PatchTabSettingsAction,
  readPlan: (planId: string) => Promise<DaemonChatTrackedPlan | null>,
): Promise<PatchTabSettingsAction> {
  const { trackedPlanId, latestRevisionNumber, trackedPlanReviewStatus } =
    action.patch;
  if (
    typeof trackedPlanId !== 'string' ||
    typeof latestRevisionNumber !== 'number' ||
    trackedPlanReviewStatus !== 'pending' ||
    action.expectedPendingPlanExitRequestId === undefined
  )
    return action;
  const plan = await readPlan(trackedPlanId).catch(() => null);
  return plan !== null && plan.latestRevisionNumber > latestRevisionNumber
    ? {
        ...action,
        patch: {
          ...action.patch,
          latestRevisionNumber: plan.latestRevisionNumber,
        },
      }
    : action;
}
