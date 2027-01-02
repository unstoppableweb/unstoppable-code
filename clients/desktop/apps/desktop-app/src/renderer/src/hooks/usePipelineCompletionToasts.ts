import { useEffect } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  localScheduleFailureNoticeReceipts,
  SCHEDULE_FAILURE_NOTICE_ACTION_LABEL,
  scheduleFailureNoticeMessage,
  scheduleFailureNoticeTitle,
  useScheduleFailureNotices,
  type ScheduleFailureNotice,
} from '@canopy/ui-app/workflows';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { useAutomationsStore } from '@/stores/automationsStore';
import { acquireAutomationsBridge } from '@/hooks/useScheduledResumeAutomations';
import { useNavigationStore } from '@/stores/navigationStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  addFailureToast,
  clearFailureToast,
  type ToastMeta,
} from '@/stores/toastStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { getToastType } from '@canopy/desktop-shared/pipelines/get-toast-type';
import { getPipelineNotificationClass } from '@canopy/desktop-shared/pipelines/get-notification-class';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import {
  ownWorkToastError,
  unclassifiedToastError,
} from '@canopy/ui-shared/lib';
import type { AppError } from '@canopy/protocol/app-errors';
import type { ExecutionEvent } from '@canopy/execution-engine/types/pipeline';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { executionBotModeBlock } from '@canopy/execution-engine/pipelines/bot-mode-block';
import {
  addBotModeBlockToast,
  botModeBlockToastKey,
  botModeBlockToastPrefix,
} from '@/lib/workflows/bot-mode-block-toast';

function pipelineFailureToastKey({
  state,
}: ExecutionEvent): string | undefined {
  return state.project_id && state.worktree_id
    ? `pipeline:${state.project_id}/${state.worktree_id}/${state.pipeline_id}`
    : undefined;
}

function clearsStopOf(event: ExecutionEvent, botId: string | null): boolean {
  const origins = parseBotModeOrigins(event.state.bot_mode_origins);
  if (origins.kind !== 'set' || origins.origins.length === 0) return false;
  return botId === null || origins.origins.some((origin) => origin === botId);
}

function pipelineFailureError(
  event: ExecutionEvent,
  message: string,
): AppError {
  return event.type === 'execution.failed'
    ? unclassifiedToastError()
    : ownWorkToastError(message);
}

export function usePipelineCompletionToasts(): void {
  useScheduleFailureToasts();
  useEffect(() => {
    const failedStarts = new Map<string, string>();
    const blockRepeats = new Map<
      string,
      {
        readonly count: number;
        readonly since: string;
        readonly latest: string;
        readonly botId: string | null;
      }
    >();
    const unsubscribe = window.pipelines.onExecutionEvent((event) => {
      const toastType = getToastType(event);
      if (!toastType) {
        return;
      }

      const { pipeline_snapshot, project_id, worktree_id } = event.state;
      const message =
        toastType === 'success'
          ? `${WORKFLOW_ITEM_LABEL} "${pipeline_snapshot.name}" completed`
          : toastType === 'warning'
            ? `${WORKFLOW_ITEM_LABEL} "${pipeline_snapshot.name}" paused`
            : `${WORKFLOW_ITEM_LABEL} "${pipeline_snapshot.name}" failed`;
      const executionId = event.executionId;
      const onClick = (): void => {
        void openPipelineExecutionFromUi({
          executionId,
          ...(project_id && worktree_id
            ? { owner: { projectId: project_id, worktreeId: worktree_id } }
            : {}),
        });
      };

      const wsName = project_id
        ? useProjectsStore.getState().projects.find((p) => p.id === project_id)
            ?.name
        : undefined;
      const eventClass = getPipelineNotificationClass(event);
      const meta: ToastMeta = {
        category: 'Pipeline',
        workspaceName: wsName,
        projectId: project_id ?? undefined,
        worktreeId: worktree_id ?? undefined,
        ...(toastType === 'warning' ? {} : { agentCompletion: true }),
        ...(project_id && worktree_id && eventClass
          ? {
              notificationScope: {
                projectId: project_id,
                worktreeId: worktree_id,
                eventClass,
              },
            }
          : {}),
      };
      const key = pipelineFailureToastKey(event);
      const block =
        toastType === 'error' ? executionBotModeBlock(event.state) : undefined;
      if (block !== undefined) {
        const blockKey = botModeBlockToastKey(event, block);
        const seen = blockRepeats.get(blockKey);
        const count = (seen?.count ?? 0) + 1;
        const since = seen?.since ?? event.state.started_at;
        const latest =
          seen !== undefined && seen.latest > event.state.started_at
            ? seen.latest
            : event.state.started_at;
        blockRepeats.set(blockKey, {
          count,
          since,
          latest,
          botId: block.botId,
        });
        addBotModeBlockToast({
          event,
          block,
          key: blockKey,
          count,
          since,
          open: onClick,
          meta,
        });
        return;
      }
      if (toastType === 'error') {
        const failedStart =
          key === undefined ? undefined : failedStarts.get(key);
        const newest =
          key !== undefined &&
          (failedStart === undefined || event.state.started_at >= failedStart);
        if (newest) failedStarts.set(key, event.state.started_at);
        addFailureToast({
          message,
          error: pipelineFailureError(event, message),
          origin: {
            label: `Open ${WORKFLOW_ITEM_LABEL.toLowerCase()}`,
            open: onClick,
          },
          ...(newest ? { key } : {}),
          meta,
        });
        return;
      }
      if (toastType === 'success') {
        for (const [blockKey, seen] of Array.from(blockRepeats.entries()))
          if (
            blockKey.startsWith(botModeBlockToastPrefix(event)) &&
            event.state.started_at >= seen.latest &&
            clearsStopOf(event, seen.botId)
          ) {
            blockRepeats.delete(blockKey);
            clearFailureToast(blockKey);
          }
      }
      if (toastType === 'success' && key !== undefined) {
        const failedStart = failedStarts.get(key);
        if (
          failedStart !== undefined &&
          event.state.started_at >= failedStart
        ) {
          failedStarts.delete(key);
          clearFailureToast(key);
        }
      }
      useGitHubStore
        .getState()
        .addToast(
          message,
          toastType === 'success' ? 'success' : 'warning',
          onClick,
          meta,
        );
    });

    return (): void => {
      unsubscribe();
    };
  }, []);
}

const RECEIPTS = localScheduleFailureNoticeReceipts(
  'schedule-failure-notices:desktop',
  reportClientAppError,
);

const NO_SCHEDULES: readonly ScheduledActivity[] = [];

const HYDRATE_DELAY_MS = 5_000;

function showNotice(notice: ScheduleFailureNotice): void {
  const open = (): void =>
    useNavigationStore.getState().openAutomationEdit({
      activityId: notice.scheduleId,
      section: 'runs',
    });
  const message = scheduleFailureNoticeMessage(notice);
  addFailureToast({
    message,
    error: ownWorkToastError(message),
    origin: { label: SCHEDULE_FAILURE_NOTICE_ACTION_LABEL, open },
    key: `schedule-failure:${notice.key}`,
    meta: {
      title: scheduleFailureNoticeTitle(notice),
      category: 'Automation',
      action: {
        label: SCHEDULE_FAILURE_NOTICE_ACTION_LABEL,
        testId: 'schedule-failure-notice-open',
        onClick: open,
      },
    },
  });
}

function useScheduleFailureToasts(): void {
  const hydrated = useAutomationsStore((state) => state.hydrated);
  const activities = useAutomationsStore((state) => state.activities);
  useEffect(() => {
    const release = acquireAutomationsBridge();
    const timer = window.setTimeout(() => {
      const current = useAutomationsStore.getState();
      if (!current.hydrated && !current.loading)
        void current
          .hydrate({ joinInFlight: true })
          .catch(reportClientAppError);
    }, HYDRATE_DELAY_MS);
    return (): void => {
      window.clearTimeout(timer);
      release();
    };
  }, []);
  useScheduleFailureNotices({
    schedules: hydrated ? activities : NO_SCHEDULES,
    receipts: RECEIPTS,
    notify: showNotice,
  });
}
