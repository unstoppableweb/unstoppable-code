import { randomUUID } from 'node:crypto';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatPlanReviewOpenKey,
  isCoreChatPlanContentValue,
  PLAN_GRANTS,
  PlanWriteResultSchema,
  type CanopyCallerDescriptor,
  type CoreChatPlanReview,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { openPlanReviewPatch } from './chat-plan-review';
import type { ChatTab } from './chat-turn-dispatch-match';

interface CodexPlan {
  readonly scope: WorkerAgentTurnScope;
  readonly turnRunId: string;
  readonly plan: string;
  readonly source?: 'codex' | 'cursor' | 'antigravity';
}

export interface UnsavedCodexPlan {
  readonly source?: 'cursor';
  readonly chatId: string;
  readonly turnRunId: string;
  readonly reason:
    | 'no_storage'
    | 'plan_too_large'
    | 'write_failed'
    | 'not_listed';
  readonly error?: string;
}

interface PlanScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface CodexPlanList {
  readonly dispatcher: () => CanopyDispatcher;
  readonly caller: CanopyCallerDescriptor;
  readonly instruction: (
    scope: PlanScope,
    planId: string,
  ) => Promise<{ id: string; text: string } | null>;
}

type ListedPlan = Pick<
  CoreChatPlanReview,
  'planId' | 'revisionNumber' | 'pendingSystemInstructions'
>;

export function awaitsCodexPlan(
  tab: Pick<ChatTab, 'trackedPlanSource' | 'hasOutstandingProposal'>,
): boolean {
  return (
    tab.trackedPlanSource === 'codex' && tab.hasOutstandingProposal === true
  );
}

async function listPlan(
  list: CodexPlanList,
  scope: PlanScope,
  plan: {
    readonly chatId: string;
    readonly content: string;
    readonly proposalRequestId: string;
  },
  listedAs: string | undefined,
): Promise<ListedPlan> {
  const shared = {
    scope,
    source: 'codex' as const,
    reviewStatus: 'pending' as const,
    initiationSource: 'user' as const,
    ...plan,
  };
  const call = (): Parameters<CanopyDispatcher['instruction']>[2] => ({
    caller: { ...list.caller, grants: [PLAN_GRANTS.write] },
    metadata: { idempotencyKey: randomUUID() },
  });
  const revised =
    listedAs === undefined
      ? null
      : PlanWriteResultSchema.parse(
          await list.dispatcher().instruction(
            'core.plan.update',
            {
              ...shared,
              planId: listedAs,
              approvedAt: null,
              dismissedAt: null,
            },
            call(),
          ),
        ).plan;
  const listed =
    revised ??
    PlanWriteResultSchema.parse(
      await list.dispatcher().instruction('core.plan.create', shared, call()),
    ).plan;
  if (!listed) throw new Error('The plan was not created.');
  const instruction = await list
    .instruction(scope, listed.id)
    .catch(() => null);
  return {
    planId: listed.id,
    revisionNumber: listed.latestRevisionNumber,
    ...(instruction && { pendingSystemInstructions: [instruction] }),
  };
}

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

function writeUnsaved({ source, ...details }: UnsavedCodexPlan): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      message:
        details.reason === 'not_listed'
          ? "A Codex turn's plan was not added to the plan list."
          : `A ${source === 'cursor' ? 'Cursor ' : ''}turn's plan was not saved for review.`,
      details,
    })}\n`,
  );
}

export function createDaemonCodexPlanProposals(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly planList?: CodexPlanList;
  readonly logUnsaved?: (details: UnsavedCodexPlan) => void;
}): (proposal: CodexPlan) => Promise<void> {
  const logUnsaved = options.logUnsaved ?? writeUnsaved;
  const inPlanList = async (
    repository: ChatStateV2Repository,
    scope: PlanScope,
    { scope: { chatId }, turnRunId, plan, source = 'codex' }: CodexPlan,
    proposalRequestId: string,
  ): Promise<ListedPlan | null> => {
    if (!options.planList || source !== 'codex') return null;
    const attempts = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    );
    if (!attempts.runHolding(chatId, turnRunId)) return null;
    const { tabsFile } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file' || tab.readOnly) return null;
    return listPlan(
      options.planList,
      scope,
      { chatId, content: plan, proposalRequestId },
      tab.trackedPlanSource === 'codex' &&
        tab.trackedPlanReviewStatus !== 'dismissed'
        ? tab.trackedPlanId
        : undefined,
    );
  };
  const save = async (
    proposal: CodexPlan,
  ): Promise<UnsavedCodexPlan['reason'] | null> => {
    const { scope: turnScope, turnRunId, plan, source = 'codex' } = proposal;
    const repository = options.getRepository();
    if (!repository) return 'no_storage';
    if (!isCoreChatPlanContentValue(plan)) return 'plan_too_large';
    const { chatId } = turnScope;
    const scope = {
      projectId: turnScope.workspaceId,
      worktreeId: turnScope.worktreeId,
    };
    const requestId = randomUUID();
    const listed = await inPlanList(
      repository,
      scope,
      proposal,
      requestId,
    ).catch((error: unknown) => {
      logUnsaved({
        chatId,
        turnRunId,
        reason: 'not_listed',
        error: errorName(error),
      });
      return null;
    });
    await repository.transactWith(
      scope,
      (current, _revision, { turnLaunchAttempts }) => {
        const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
        if (
          !tab ||
          tab.kind === 'file' ||
          tab.readOnly ||
          !turnLaunchAttempts?.runHolding(chatId, turnRunId)
        )
          return [];
        const patch = openPlanReviewPatch(tab, {
          requestId,
          source,
          reviewMode: 'proposal',
          content: { plan, source },
          ...listed,
        });
        return patch
          ? [{ type: 'tab.metadata_patched', tabId: chatId, patch }]
          : [];
      },
      {
        source: 'provider',
        mutationId: chatPlanReviewOpenKey(chatId, requestId),
        chatIds: [chatId],
      },
    );
    return null;
  };
  return async (proposal) => {
    const failure = await save(proposal).then(
      (reason) => reason && { reason },
      (error: unknown) => ({
        reason: 'write_failed' as const,
        error: errorName(error),
      }),
    );
    if (failure)
      logUnsaved({
        chatId: proposal.scope.chatId,
        turnRunId: proposal.turnRunId,
        ...(proposal.source === 'cursor' && { source: proposal.source }),
        ...failure,
      });
  };
}
