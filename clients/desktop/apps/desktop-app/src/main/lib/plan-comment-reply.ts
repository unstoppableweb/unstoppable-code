import {
  IPC_CHANNELS,
  type TrackedPlansUpdatedEvent,
} from '@canopy/desktop-shared/types';
import {
  appendPlanCommentReply,
  PLAN_COMMENT_HANDOFF_GRACE_MS,
  waitForSubmittedPlanCommentThread,
  type AppendPlanCommentReplyResult,
} from './plan-persistence';
import { queueSharedPlanSync } from './shared-plan-sync';
import { sendToAllWindows } from './window-send';

export interface ReplyToPlanCommentThreadRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly threadId: string;
  readonly body: string;
  readonly resolve: boolean;
  readonly requireSubmittedThread: boolean;
}

async function appendReplyAfterHandoff(
  request: ReplyToPlanCommentThreadRequest,
): Promise<AppendPlanCommentReplyResult> {
  const append = (): Promise<AppendPlanCommentReplyResult> =>
    appendPlanCommentReply({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      planId: request.planId,
      threadId: request.threadId,
      body: request.body,
      resolve: request.resolve,
      requireSubmittedThread: request.requireSubmittedThread,
    });

  const first = await append();
  if (
    first.ok ||
    first.reason !== 'not-submitted' ||
    !request.requireSubmittedThread
  ) {
    return first;
  }

  const submitted = await waitForSubmittedPlanCommentThread(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      planId: request.planId,
      threadId: request.threadId,
    },
    PLAN_COMMENT_HANDOFF_GRACE_MS,
  );
  return submitted ? append() : first;
}

export async function replyToPlanCommentThread(
  request: ReplyToPlanCommentThreadRequest,
): Promise<AppendPlanCommentReplyResult> {
  const result = await appendReplyAfterHandoff(request);
  const plan = result.ok ? result.plan : undefined;
  if (!plan) {
    return result;
  }

  sendToAllWindows(IPC_CHANNELS.trackedPlansUpdated, {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    plan,
    change: 'upsert',
  } satisfies TrackedPlansUpdatedEvent);

  queueSharedPlanSync(plan, 'plan');

  return result;
}
