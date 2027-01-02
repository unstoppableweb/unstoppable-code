import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { retiresSupersededPlanExit } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import type {
  CanopyInstructionParams,
  CoreChatPlanReview,
  CoreChatPlanReviewWithdrawResult,
} from '@canopy/protocol/canopy-core';
import { getProviderForModel } from './chat-repository-port';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatRuntime = ChatState['runtimeByChatId'][string];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
export type PlanPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];
type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
export type PlanApproval = NonNullable<SendParams['planReviewApproval']>;
export type PlanImplementation = NonNullable<
  SendParams['trackedPlanImplementation']
>;

const BUSY_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export const REASON_PLAN_REVIEW_CHANGED =
  'The plan review changed or the chat is busy. Review the current proposal before implementing it.';
export const REASON_SAVED_PLAN_CHANGED =
  'The saved plan changed. Request a new proposal before implementing it.';
export const REASON_PLAN_TARGET_BUSY =
  'The plan implementation target is unavailable or busy.';
export const REASON_PLAN_ALREADY_STARTED =
  'This plan is already being implemented. Wait for that turn to end, or stop it.';
export const PLAN_SEND_REASONS = [
  REASON_PLAN_ALREADY_STARTED,
  REASON_PLAN_REVIEW_CHANGED,
  REASON_SAVED_PLAN_CHANGED,
  REASON_PLAN_TARGET_BUSY,
] as const;

function withoutPlanFile(
  tab: PersistedTab,
  planId: string | undefined,
): NonNullable<PersistedTab['pendingSystemInstructions']> {
  return (tab.pendingSystemInstructions ?? []).filter(
    ({ id }) => id !== `plan-file-location:${planId}`,
  );
}

export function openPlanReviewPatch(
  tab: PersistedTab,
  review: CoreChatPlanReview,
): PlanPatch | null {
  const { source, reviewMode, requestId, planId, revisionNumber } = review;
  if (source === 'opencode' && tab.planMode !== true) return null;
  const replacesAnotherPlan =
    planId === undefined &&
    tab.trackedPlanId !== undefined &&
    source !== undefined &&
    source !== (tab.trackedPlanSource ?? 'claude');
  const unlinks =
    replacesAnotherPlan ||
    (source === 'antigravity' &&
      reviewMode === 'proposal' &&
      tab.trackedPlanReviewStatus === 'dismissed');
  const added = review.pendingSystemInstructions ?? [];
  const addedIds = new Set(added.map(({ id }) => id));
  const instructions = [
    ...withoutPlanFile(tab, unlinks ? tab.trackedPlanId : undefined).filter(
      ({ id }) => !addedIds.has(id),
    ),
    ...added,
  ];
  return {
    ...(unlinks && {
      trackedPlanId: null,
      latestRevisionNumber: null,
    }),
    pendingPlanExit: {
      ...review.content,
      ...(source !== undefined && { source }),
      ...(reviewMode !== undefined && { reviewMode }),
    },
    pendingPlanExitRequestId: requestId,
    pendingSystemInstructions: instructions.length > 0 ? instructions : null,
    trackedPlanReviewStatus: 'pending',
    ...(reviewMode === 'proposal' && { hasOutstandingProposal: true }),
    ...(planId !== undefined && { trackedPlanId: planId }),
    ...(source !== undefined && { trackedPlanSource: source }),
    ...(revisionNumber !== undefined && {
      latestRevisionNumber: revisionNumber,
    }),
    attentionDismissedAt: null,
  };
}

export function withdrawPlanReview(tab: PersistedTab): {
  readonly result: CoreChatPlanReviewWithdrawResult;
  readonly patch?: PlanPatch;
} {
  if (tab.planMode !== true) return { result: { outcome: 'not_in_plan_mode' } };
  const planId = tab.trackedPlanId;
  if (
    planId === undefined ||
    tab.trackedPlanSource !== 'opencode' ||
    tab.trackedPlanReviewStatus === 'dismissed'
  )
    return { result: { outcome: 'none' } };
  const instructions = withoutPlanFile(tab, planId);
  return {
    result: { outcome: 'withdrawn', planId },
    patch: {
      pendingPlanExit: null,
      pendingPlanExitRequestId: null,
      trackedPlanId: null,
      trackedPlanSource: null,
      trackedPlanReviewStatus: null,
      latestRevisionNumber: null,
      hasOutstandingProposal: false,
      pendingSystemInstructions: instructions.length > 0 ? instructions : null,
    },
  };
}

export function supersededPlanExitPatch(
  tab: PersistedTab,
): PlanPatch | undefined {
  return retiresSupersededPlanExit(tab)
    ? { pendingPlanExit: null, pendingPlanExitRequestId: null }
    : undefined;
}

export function approvalMatches(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  approval: PlanApproval,
): boolean {
  const provider =
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : 'claude');
  return (
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.planMode === true &&
    tab.trackedPlanSource === 'opencode' &&
    tab.pendingPlanExit?.source === 'opencode' &&
    tab.pendingPlanExitRequestId === approval.requestId &&
    tab.trackedPlanId === approval.planId &&
    tab.latestRevisionNumber === approval.revisionNumber &&
    tab.trackedPlanReviewStatus === 'pending' &&
    provider === 'opencode' &&
    runtime?.activeTurn === undefined &&
    (runtime?.queuedMessageIds.length ?? 0) === 0 &&
    !BUSY_STATUSES.has(runtime?.status ?? 'idle')
  );
}

export function implementationRunning(
  state: Pick<ChatState, 'runtimeByChatId' | 'tabsFile'>,
  implementation: Pick<PlanImplementation, 'planId' | 'revisionNumber'>,
): boolean {
  return state.tabsFile.tabs.some((candidate) => {
    const link = candidate.trackedPlanImplementation;
    const live = state.runtimeByChatId[candidate.id];
    return (
      link?.planId === implementation.planId &&
      link.revisionNumber === implementation.revisionNumber &&
      !link.outcome &&
      (live?.activeTurn?.userMessageId === link.userMessageId ||
        live?.queuedMessages?.some(
          ({ request }) => request.userMessageId === link.userMessageId,
        ) === true)
    );
  });
}

export function implementationBlocked(
  state: Pick<ChatState, 'runtimeByChatId' | 'tabsFile'>,
  tab: PersistedTab,
  implementation: Pick<PlanImplementation, 'planId' | 'revisionNumber'>,
): boolean {
  const runtime = state.runtimeByChatId[tab.id];
  if (
    BUSY_STATUSES.has(runtime?.status ?? 'idle') ||
    (runtime?.queuedMessages?.length ?? 0) > 0 ||
    tab.providerType === 'cursor' ||
    tab.executionHarness === 'cursor'
  )
    return true;
  return implementationRunning(state, implementation);
}

export function pairedPlanStartHolds(
  tab: PersistedTab,
  messageId: string,
  implementation: Pick<
    PlanImplementation,
    'planId' | 'revisionNumber' | 'userMessageId'
  >,
): boolean {
  return (
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.planMode !== true &&
    implementation.userMessageId === messageId &&
    tab.trackedPlanId === implementation.planId &&
    tab.latestRevisionNumber === implementation.revisionNumber &&
    tab.trackedPlanReviewStatus === 'approved' &&
    !tab.pendingPlanExit &&
    !tab.pendingPlanExitRequestId &&
    tab.trackedPlanSource !== 'opencode' &&
    tab.trackedPlanSource !== 'cursor'
  );
}

export interface HeldPlanRecord {
  readonly source: PersistedTab['trackedPlanSource'];
  readonly outsideChats: boolean;
}

function scopeTracksPlan(
  state: Pick<ChatState, 'archivesFile' | 'tabsFile'>,
  planId: string,
): boolean {
  return [
    ...state.tabsFile.tabs,
    ...state.archivesFile.archived.map((archived) => archived.tab),
  ].some((tab) => tab.trackedPlanId === planId);
}

export function fullWindowPlanStartHolds(
  state: Pick<ChatState, 'archivesFile' | 'tabsFile'>,
  tab: PersistedTab,
  messageId: string,
  implementation: Pick<PlanImplementation, 'planId' | 'userMessageId'>,
  record: HeldPlanRecord | undefined,
): boolean {
  if (!record) return false;
  const { source, outsideChats } = record;
  return (
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.planMode !== true &&
    implementation.userMessageId === messageId &&
    (tab.trackedPlanId === implementation.planId ||
      (tab.trackedPlanId === undefined &&
        outsideChats &&
        !scopeTracksPlan(state, implementation.planId))) &&
    source !== undefined &&
    source !== 'cursor'
  );
}

export function pairedPlanStartRestore(
  tab: PersistedTab,
  implementation: Pick<PlanImplementation, 'planId' | 'revisionNumber'>,
  source: PersistedTab['trackedPlanSource'],
): PlanSendRestore {
  return {
    tracking: {
      trackedPlanImplementation: tab.trackedPlanImplementation ?? null,
      ...(tab.trackedPlanId !== implementation.planId && {
        trackedPlanId: tab.trackedPlanId ?? null,
      }),
      ...(tab.trackedPlanSource !== source && {
        trackedPlanSource: tab.trackedPlanSource ?? null,
      }),
      ...(tab.latestRevisionNumber !== implementation.revisionNumber && {
        latestRevisionNumber: tab.latestRevisionNumber ?? null,
      }),
      ...(tab.trackedPlanReviewStatus !== 'approved' && {
        trackedPlanReviewStatus: tab.trackedPlanReviewStatus ?? null,
      }),
    },
  };
}

export function planLinksOf(
  state: Pick<ChatState, 'archivesFile' | 'tabsFile'>,
  tab: PersistedTab,
  { planId, revisionNumber }: PlanImplementation,
): string[] {
  const chats = [
    ...state.tabsFile.tabs,
    ...state.archivesFile.archived.map((archived) => archived.tab),
  ];
  const links = new Set<string>();
  for (const chat of chats) {
    const link = chat.trackedPlanImplementation;
    if (
      link &&
      (chat.id === tab.id ||
        (link.planId === planId && link.revisionNumber === revisionNumber))
    )
      links.add(link.userMessageId);
  }
  return [...links];
}

export function planStartedSince(
  state: Pick<ChatState, 'archivesFile' | 'tabsFile'>,
  tab: PersistedTab,
  implementation: PlanImplementation,
  before: readonly string[] = [],
): boolean {
  return planLinksOf(state, tab, implementation).some(
    (messageId) => !before.includes(messageId),
  );
}

export interface PlanSendPatches {
  readonly patch: PlanPatch;
  readonly restore: PlanSendRestore;
}
export interface PlanSendRestore {
  readonly review?: PlanPatch;
  readonly tracking?: PlanPatch;
}

export function planSendPatches(
  tab: PersistedTab,
  messageId: string,
  approval: PlanApproval | undefined,
  implementation: PlanImplementation | undefined,
  source: PersistedTab['trackedPlanSource'],
): PlanSendPatches {
  return {
    patch: {
      ...(approval && {
        planMode: false,
        pendingPlanExit: null,
        pendingPlanExitRequestId: null,
        trackedPlanReviewStatus: 'approved' as const,
        hasOutstandingProposal: false,
        planReviewAdmissionId: messageId,
      }),
      ...(implementation && {
        trackedPlanId: implementation.planId,
        trackedPlanSource: source,
        latestRevisionNumber: implementation.revisionNumber,
        trackedPlanReviewStatus: 'approved' as const,
        trackedPlanImplementation: implementation,
      }),
    },
    restore: {
      ...(approval && {
        review: {
          planMode: tab.planMode ?? null,
          pendingPlanExit: tab.pendingPlanExit ?? null,
          pendingPlanExitRequestId: tab.pendingPlanExitRequestId ?? null,
          trackedPlanReviewStatus: tab.trackedPlanReviewStatus ?? null,
          hasOutstandingProposal: tab.hasOutstandingProposal ?? null,
          planReviewAdmissionId: null,
        },
      }),
      ...(implementation && {
        tracking: {
          trackedPlanImplementation: tab.trackedPlanImplementation ?? null,
          trackedPlanId: tab.trackedPlanId ?? null,
          trackedPlanSource: tab.trackedPlanSource ?? null,
          latestRevisionNumber: tab.latestRevisionNumber ?? null,
          ...(!approval && {
            trackedPlanReviewStatus: tab.trackedPlanReviewStatus ?? null,
          }),
        },
      }),
    },
  };
}

export interface ClosedPlanReview {
  readonly requestId: string;
  readonly planId: string;
  readonly revisionNumber: number;
  readonly startedMessageId: string | undefined;
  readonly review: PlanPatch;
}

export function closedPlanReviewOf(
  tab: PersistedTab,
  approved: PlanPatch,
): ClosedPlanReview | undefined {
  const {
    pendingPlanExitRequestId: requestId,
    trackedPlanId: planId,
    latestRevisionNumber: revisionNumber,
  } = tab;
  if (
    approved.trackedPlanReviewStatus !== 'approved' ||
    approved.pendingPlanExit !== null ||
    !tab.pendingPlanExit ||
    tab.trackedPlanReviewStatus !== 'pending' ||
    requestId === undefined ||
    planId === undefined ||
    revisionNumber === undefined
  )
    return undefined;
  return {
    requestId,
    planId,
    revisionNumber,
    startedMessageId: tab.trackedPlanImplementation?.userMessageId,
    review: {
      planMode: tab.planMode ?? null,
      proposalMode: tab.proposalMode ?? null,
      pendingPlanExit: tab.pendingPlanExit,
      pendingPlanExitRequestId: requestId,
      trackedPlanReviewStatus: 'pending',
      hasOutstandingProposal: tab.hasOutstandingProposal ?? null,
    },
  };
}

export function reopenedPlanReview(
  tab: PersistedTab,
  closed: ClosedPlanReview | undefined,
  asked: Pick<ClosedPlanReview, 'requestId' | 'planId' | 'revisionNumber'>,
): PlanPatch | undefined {
  return closed !== undefined &&
    closed.requestId === asked.requestId &&
    closed.planId === asked.planId &&
    closed.revisionNumber === asked.revisionNumber &&
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.planMode !== true &&
    !tab.pendingPlanExit &&
    !tab.pendingPlanExitRequestId &&
    tab.trackedPlanId === closed.planId &&
    tab.latestRevisionNumber === closed.revisionNumber &&
    tab.trackedPlanReviewStatus === 'approved' &&
    tab.trackedPlanImplementation?.userMessageId === closed.startedMessageId
    ? closed.review
    : undefined;
}

const restores = new Map<string, PlanSendRestore>();
const MAX_RESTORES = 512;

export function rememberPlanSend(
  messageId: string,
  restore: PlanSendRestore,
): void {
  restores.delete(messageId);
  restores.set(messageId, restore);
  for (const oldest of restores.keys()) {
    if (restores.size <= MAX_RESTORES) break;
    restores.delete(oldest);
  }
}

export function forgetPlanSend(messageId: string): void {
  restores.delete(messageId);
}

export function unstartedPlanSendMutations(
  tab: PersistedTab,
  messageId: string,
  outcome: 'failed' | 'cancelled',
): ChatMutation[] {
  const restore = restores.get(messageId);
  const linked = tab.trackedPlanImplementation?.userMessageId === messageId;
  const tracking = !linked
    ? undefined
    : (restore?.tracking ??
      (outcome === 'cancelled'
        ? { trackedPlanImplementation: null }
        : undefined));
  const review =
    tab.planReviewAdmissionId === messageId ? restore?.review : undefined;
  return [tracking, review].flatMap((patch): ChatMutation[] =>
    patch ? [{ type: 'tab.metadata_patched', tabId: tab.id, patch }] : [],
  );
}
