import { useEffect, type JSX } from 'react';
import { useStore } from 'zustand';
import {
  CopyDetailsButton,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { webCoreLocalId } from '@/lib/chat-authority';
import { copyTextToClipboard } from '@/lib/clipboard';
import { cloudCoworkStore } from './cloud-cowork-store';
import { retryCloudTask } from './useCloudCoworkSidebar';
import { markCloudTaskShown } from './task-creation-timing';

export const CLOUD_TASK_CREATION_UNKNOWN = "It'll show in the list if it was.";

export function CloudTaskCreationNotice({
  projectId,
  worktreeId,
  draftText,
  readDraftText,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly draftText: string;
  readonly readDraftText: () => string;
}): JSX.Element | null {
  const workspaceId = webCoreLocalId(projectId);
  const taskId = webCoreLocalId(worktreeId);
  const task = useStore(cloudCoworkStore, (state) =>
    workspaceId === null || taskId === null
      ? undefined
      : state.tasksByProject[`web-core:${workspaceId}`]?.find(
          (each) => each.worktreeId === taskId,
        ),
  );
  const creation = task?.creation;
  const details = creation === 'failed' ? task?.creationError : undefined;
  useEffect(() => {
    if (taskId !== null) markCloudTaskShown(taskId, 'composerUsable');
  }, [taskId]);
  if (creation !== 'unknown' && creation !== 'failed') return null;
  const unknown = creation === 'unknown';
  return (
    <Notice
      {...(unknown
        ? {
            intent: 'attention' as const,
            title: "Couldn't confirm this task was created",
            'data-testid': 'chat-input-cloud-task-creation-unknown',
          }
        : {
            errorSource: 'chat-input-cloud-task-creation-failed',
            intent: 'destructive' as const,
            title: "Couldn't create this task",
            'data-testid': 'chat-input-cloud-task-creation-failed',
          })}
      actions={
        <>
          {draftText === '' ? null : (
            <NoticeButton
              variant="secondary"
              onClick={(): void => {
                void copyTextToClipboard(readDraftText()).catch(
                  reportClientAppError,
                );
              }}
              data-testid="chat-input-cloud-task-creation-copy-draft"
            >
              Copy draft
            </NoticeButton>
          )}
          {details === undefined ? null : (
            <CopyDetailsButton
              details={details}
              data-testid="chat-input-cloud-task-creation-copy-details"
            />
          )}
          <NoticeButton
            variant="secondary"
            onClick={(): void => {
              retryCloudTask(projectId, worktreeId);
            }}
            data-testid="chat-input-cloud-task-creation-retry"
          >
            Try again
          </NoticeButton>
        </>
      }
    >
      {unknown
        ? CLOUD_TASK_CREATION_UNKNOWN
        : draftText === ''
          ? null
          : 'Your draft is still here.'}
    </Notice>
  );
}
