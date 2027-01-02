import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import {
  endUnstartedSend,
  type UnstartedSendTarget,
} from '../canopy-runtime/unstarted-send';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  automationSendIds,
  staysNativeAutomationSend,
} from './automation-send';

const ASK_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_AFTER_MS = [1_000, 5_000, 15_000, 60_000, 300_000] as const;

function interruptedNewChat(
  activity: Pick<ScheduledActivity, 'action' | 'agentScheduledSend'>,
  action: Extract<ScheduledActivity['action'], { type: 'worktree_prompt' }>,
  runId: string,
): UnstartedSendTarget[] {
  const { workspaceId, existingWorktreeId } = action;
  if (existingWorktreeId === undefined || !staysNativeAutomationSend(activity))
    return [];
  const { tabId, userMessageId } = automationSendIds(
    runId,
    'create',
    undefined,
  );
  return [
    {
      projectId: workspaceId,
      worktreeId: worktreeIdForSavedReference(workspaceId, existingWorktreeId),
      chatId: tabId,
      userMessageId,
    },
  ];
}

export function interruptedSends(
  file: {
    readonly activities: readonly Pick<
      ScheduledActivity,
      'id' | 'action' | 'agentScheduledSend'
    >[];
    readonly recentRuns: readonly ScheduledActivityRun[];
  },
  now: number,
): UnstartedSendTarget[] {
  return file.recentRuns.flatMap((run) => {
    const activity = file.activities.find(({ id }) => id === run.activityId);
    const action = activity?.action;
    if (
      !activity ||
      run.recovered !== true ||
      run.status !== 'failure' ||
      now - Date.parse(run.completedAt ?? run.startedAt) > ASK_WITHIN_MS
    )
      return [];
    if (action?.type === 'worktree_prompt')
      return interruptedNewChat(activity, action, run.id);
    if (
      action?.type !== 'worktree_session_prompt' ||
      action.purpose === 'usage_limit_resume'
    )
      return [];
    return [
      {
        projectId: action.workspaceId,
        worktreeId: action.worktreeId,
        chatId: action.chatId,
        userMessageId: `automation-${run.id}`,
        ...(!staysNativeAutomationSend(activity) && {
          commandId: automationSendIds(run.id, 'session', undefined).commandId,
        }),
      },
    ];
  });
}

async function askUntilAnswered(
  send: UnstartedSendTarget,
  isCurrent: () => boolean,
): Promise<void> {
  for (const waitMs of [...RETRY_AFTER_MS, undefined]) {
    if (!isCurrent()) return;
    try {
      await endUnstartedSend(send);
      return;
    } catch (error) {
      if (waitMs === undefined) {
        logMainProcessWarn(
          '[automations] Could not settle the message of a run a restart interrupted',
          error,
        );
        return;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs).unref();
      });
    }
  }
}

export async function endInterruptedSends(
  sends: readonly UnstartedSendTarget[],
  isCurrent: () => boolean,
): Promise<void> {
  await Promise.all(sends.map((send) => askUntilAnswered(send, isCurrent)));
}
