import { basename } from 'node:path';
import type { CoreWorkspaceTaskRevisions } from '@canopy/protocol/canopy-core';
import { LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import {
  inspectDestructiveJournals,
  lifecycleJournalSlotName,
} from '../w5/destructive-journal';
import {
  createProjectTaskLookup,
  type ProjectTaskAnswer,
  type ProjectTaskLookupOptions,
  type ProjectTaskRequest,
} from './project-task-lookup';

type FoundTask = Extract<ProjectTaskAnswer, { answer: 'found' }>['task'];

export type TaskRunAnswer =
  | ProjectTaskAnswer
  | {
      readonly answer: 'being_removed';
      readonly task: FoundTask;
      readonly revisions: CoreWorkspaceTaskRevisions;
    }
  | { readonly answer: 'unavailable'; readonly reason: 'removals_unreadable' };

export type TaskRunCheck = (
  request: ProjectTaskRequest,
  signal?: AbortSignal,
) => Promise<TaskRunAnswer>;

const REMOVALS_UNREADABLE = {
  answer: 'unavailable',
  reason: 'removals_unreadable',
} as const satisfies TaskRunAnswer;

const SLOT_NAME = /^[a-f0-9]{64}\.json$/;

export interface TaskRunCheckOptions extends ProjectTaskLookupOptions {
  readonly isRetiringSharedTask: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
}

export function createTaskRunCheck(options: TaskRunCheckOptions): TaskRunCheck {
  const lookup = createProjectTaskLookup(options);
  return async (request, signal) => {
    const found = await lookup(request, signal);
    if (found.answer !== 'found') return found;
    const { task, revisions } = found;
    const taskIds = [task.taskId, task.storageKey];
    const slots = new Set([
      lifecycleJournalSlotName(task.workspaceId),
      ...taskIds.map((id) => lifecycleJournalSlotName(task.workspaceId, id)),
    ]);
    const { records, issues } = await inspectDestructiveJournals(
      options.dataRoot,
    );
    if (
      records.some(
        ({ record }) =>
          record.workspaceId === task.workspaceId &&
          record.state !== 'completed' &&
          (record.worktreeId === undefined ||
            taskIds.includes(record.worktreeId)),
      )
    )
      return { answer: 'being_removed', task, revisions };
    const mayHideRemoval =
      issues.some(({ path }) => {
        const name = basename(path);
        return (
          path === 'w5/destructive-lifecycles' ||
          slots.has(name) ||
          (LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name) &&
            !SLOT_NAME.test(name))
        );
      }) ||
      records.some(
        ({ name, record }) =>
          slots.has(name) &&
          name !==
            lifecycleJournalSlotName(record.workspaceId, record.worktreeId),
      );
    if (mayHideRemoval) return REMOVALS_UNREADABLE;
    if (task.kind === 'shared_folder') {
      let retiring: boolean;
      try {
        retiring = await options.isRetiringSharedTask({
          projectId: task.workspaceId,
          worktreeId: task.taskId,
        });
      } catch {
        return REMOVALS_UNREADABLE;
      }
      if (retiring) return { answer: 'being_removed', task, revisions };
    }
    return lookup(request, signal);
  };
}
