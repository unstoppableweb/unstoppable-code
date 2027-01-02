import type { DaemonChatPlanApprovals } from './chat-plan-approvals';
import { readFile } from 'node:fs/promises';
import {
  createPlanEngine,
  withPlanStateLock,
} from '@canopy/core-runtime/node/plans';
import { createDaemonTrackedPlansPathResolver } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import { planExploreFilePathUnder } from '@canopy/core-runtime/node/plans/plan-file-sync';
import { toTrackedPlan } from '@canopy/core-runtime/plans';
import type {
  DaemonTerminalPlanPort,
  TerminalReviewedPlan,
} from './chat-host-terminal-plan';

const BUSY_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';

type TrackedPlan = NonNullable<ReturnType<typeof toTrackedPlan>>;

async function holdsUnreviewedEdit(
  dataRoot: string,
  reviewed: TerminalReviewedPlan,
  plan: TrackedPlan,
): Promise<boolean> {
  const strict = plan.source === 'opencode';
  try {
    const text = await readFile(
      planExploreFilePathUnder(dataRoot, reviewed),
      'utf8',
    );
    return (
      text !== plan.content &&
      (strict || !plan.revisions.some(({ content }) => content === text))
    );
  } catch (error) {
    return strict || !isMissing(error);
  }
}

export function daemonTerminalPlanRules(
  dataRoot: string,
  approvals?: DaemonChatPlanApprovals,
): DaemonTerminalPlanPort {
  const statePath = createDaemonTrackedPlansPathResolver(dataRoot);
  const engine = createPlanEngine({ statePath });
  return {
    ...(approvals && {
      approveReview: async (
        plan: TerminalReviewedPlan,
        at: string,
      ): Promise<boolean> => {
        if (!(await approvals.startable(plan))) return false;
        if (await approvals.approve(plan, at, 'claude')) return true;
        const existing = toTrackedPlan(await engine.get(plan, plan.planId));
        return (
          existing?.source === 'claude' &&
          existing.reviewStatus === 'approved' &&
          existing.latestRevisionNumber === plan.revisionNumber
        );
      },
    }),
    whileApproved: (reviewed, commit, pending) =>
      withPlanStateLock(statePath(reviewed), async () => {
        const plan = toTrackedPlan(await engine.get(reviewed, reviewed.planId));
        if (
          !plan ||
          (pending && plan.source !== 'claude') ||
          (plan.reviewStatus !== 'approved' &&
            !(pending && plan.reviewStatus === 'pending')) ||
          plan.latestRevisionNumber !== reviewed.revisionNumber ||
          (await holdsUnreviewedEdit(dataRoot, reviewed, plan))
        )
          return { accepted: false };
        return { accepted: true, result: await commit(plan.source) };
      }),
    implementationBlocked(state, tab, { planId, revisionNumber }) {
      const runtime = state.runtimeByChatId[tab.id];
      if (
        BUSY_STATUSES.has(runtime?.status ?? 'idle') ||
        (runtime?.queuedMessages?.length ?? 0) > 0 ||
        tab.providerType === 'cursor' ||
        tab.executionHarness === 'cursor'
      )
        return true;
      return state.tabsFile.tabs.some((candidate) => {
        const link = candidate.trackedPlanImplementation;
        const live = state.runtimeByChatId[candidate.id];
        return (
          link?.planId === planId &&
          link.revisionNumber === revisionNumber &&
          !link.outcome &&
          (live?.activeTurn?.userMessageId === link.userMessageId ||
            live?.queuedMessages?.some(
              ({ request }) => request.userMessageId === link.userMessageId,
            ) === true)
        );
      });
    },
    planSendPatches: (tab, _messageId, implementation, source) => ({
      patch: {
        trackedPlanId: implementation.planId,
        trackedPlanSource: source,
        latestRevisionNumber: implementation.revisionNumber,
        trackedPlanReviewStatus: 'approved',
        trackedPlanImplementation: implementation,
      },
      restore: {
        tracking: {
          trackedPlanImplementation: tab.trackedPlanImplementation ?? null,
          trackedPlanId: tab.trackedPlanId ?? null,
          trackedPlanSource: tab.trackedPlanSource ?? null,
          latestRevisionNumber: tab.latestRevisionNumber ?? null,
          trackedPlanReviewStatus: tab.trackedPlanReviewStatus ?? null,
        },
      },
    }),
    reasons: {
      savedPlanChanged:
        'The saved plan changed. Request a new proposal before implementing it.',
      targetBusy: 'The plan implementation target is unavailable or busy.',
    },
  };
}
