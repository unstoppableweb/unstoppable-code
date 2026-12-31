import type { CanopyJsonValue } from '@canopy/protocol/canopy-core';

export interface ScheduleCase {
  readonly name: string;
  readonly action: CanopyJsonValue;
  readonly namesWorktree: boolean;
}

export function repeatingSchedule(action: CanopyJsonValue): {
  [key: string]: CanopyJsonValue;
} {
  return {
    version: 1,
    id: 'daily',
    name: 'Daily',
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    failureCount: 0,
  };
}

export function scheduleActionCases(
  projectId: string,
  worktreeId: string,
): readonly ScheduleCase[] {
  const other = '33333333-3333-4333-8333-333333333333';
  const chat = { chatId: 'chat', prompt: 'Work' };
  const workflow = { type: 'worktree_pipeline', pipelineId: 'daily' };
  const own = {
    ...workflow,
    pipelineSource: 'user',
    target: { kind: 'global' },
  };
  const named = (name: string, action: CanopyJsonValue): ScheduleCase => ({
    name,
    action,
    namesWorktree: true,
  });
  const free = (name: string, action: CanopyJsonValue): ScheduleCase => ({
    name,
    action,
    namesWorktree: false,
  });
  return [
    named('a message to a chat', {
      ...chat,
      type: 'worktree_session_prompt',
      workspaceId: projectId,
      worktreeId,
    }),
    named('a new chat in the worktree', {
      type: 'worktree_prompt',
      workspaceId: projectId,
      existingWorktreeId: worktreeId,
      prompt: 'Work',
    }),
    named('a new worktree based on the worktree', {
      type: 'worktree_prompt',
      workspaceId: projectId,
      baseWorktreeId: worktreeId,
      prompt: 'Work',
    }),
    named('a new chat in a task of a chat project', {
      type: 'standalone_prompt',
      chatProjectId: projectId,
      workEntryId: worktreeId,
      prompt: 'Work',
    }),
    named('a workflow run that resumes', {
      type: 'pipeline_execution_resume',
      executionId: 'run',
      statusReasonIds: [],
      provider: 'claude',
      purpose: 'usage_limit_resume',
      pipelineName: 'Daily',
      projectId,
      worktreeId,
    }),
    named('a project workflow in the worktree', {
      ...workflow,
      pipelineSource: 'project',
      workspaceId: projectId,
      target: { kind: 'task', taskId: worktreeId },
    }),
    named('a workflow in a new worktree based on the worktree', {
      ...workflow,
      pipelineSource: 'bundled',
      workspaceId: projectId,
      target: { kind: 'new_worktree' },
      baseWorktreeId: worktreeId,
    }),
    named('a workflow saved before targets were, based on the worktree', {
      ...workflow,
      workspaceId: projectId,
      baseWorktreeId: worktreeId,
    }),
    named('an own workflow that reads the worktree from its inputs', {
      ...own,
      inputs: { project_id: projectId, task_id: worktreeId },
    }),
    named('an own workflow that reads the base worktree from its inputs', {
      ...own,
      inputs: { project_id: projectId, base_task_id: worktreeId },
    }),
    named('a project folder workflow that reads the worktree from its inputs', {
      ...own,
      workspaceId: projectId,
      target: { kind: 'project' },
      inputs: { task_id: worktreeId },
    }),
    named('a workflow saved without a source, with inputs', {
      ...workflow,
      inputs: { project_id: projectId, task_id: worktreeId },
    }),
    ...['bundled', 'project', 'shared', 'curated'].map((pipelineSource) =>
      named(`a ${pipelineSource} workflow with inputs`, {
        ...own,
        pipelineSource,
        inputs: { project_id: projectId, task_id: worktreeId },
      }),
    ),
    named('a project workflow in its project folder, with inputs', {
      ...workflow,
      pipelineSource: 'project',
      workspaceId: projectId,
      target: { kind: 'project' },
      inputs: { project_id: projectId, task_id: worktreeId },
    }),
    named('an own workflow that only gets the task', {
      ...own,
      inputs: { task_id: worktreeId },
    }),
    named('a shared workflow that only gets the task', {
      ...own,
      pipelineSource: 'shared',
      inputs: { task_id: worktreeId },
    }),
    named('a workflow saved in another project that only gets the task', {
      ...own,
      workspaceId: 'other',
      target: { kind: 'project' },
      inputs: { task_id: worktreeId },
    }),
    named('a workflow that gets the task and a Bot', {
      ...own,
      inputs: { bot_id: 'app_advisor', task_id: worktreeId },
    }),
    named('a workflow that gets the base worktree by its other name', {
      ...own,
      inputs: { project_id: projectId, base_worktree_id: worktreeId },
    }),
    named('a workflow that only gets the base worktree by its other name', {
      ...own,
      inputs: { base_worktree_id: worktreeId },
    }),
    free('a project workflow whose inputs name another worktree', {
      ...own,
      pipelineSource: 'project',
      inputs: { project_id: projectId, task_id: other },
    }),
    free('a workflow that only gets the task of another worktree', {
      ...own,
      inputs: { task_id: other, base_worktree_id: other },
    }),
    free('a message to a chat of another project', {
      ...chat,
      type: 'worktree_session_prompt',
      workspaceId: 'other',
      worktreeId,
    }),
    free('a new chat in another worktree', {
      type: 'worktree_prompt',
      workspaceId: projectId,
      existingWorktreeId: other,
      baseWorktreeId: worktreeId,
      prompt: 'Work',
    }),
    free('a new worktree each time', {
      type: 'worktree_prompt',
      workspaceId: projectId,
      prompt: 'Work',
    }),
    free('a new task of a chat project', {
      type: 'standalone_prompt',
      chatProjectId: projectId,
      prompt: 'Work',
    }),
    free('a Bot chat', {
      type: 'app_advisor_prompt',
      workEntryId: worktreeId,
      prompt: 'Work',
    }),
    free('a workflow in the project folder', {
      ...workflow,
      pipelineSource: 'project',
      workspaceId: projectId,
      target: { kind: 'project' },
    }),
    free('a workflow without a project', own),
    free('an own workflow whose inputs name another project', {
      ...own,
      inputs: { project_id: 'other', task_id: worktreeId },
    }),
  ];
}

export function unknownScheduleActions(
  projectId: string,
  worktreeId: string,
): readonly { readonly name: string; readonly action: CanopyJsonValue }[] {
  const workflow = {
    type: 'worktree_pipeline',
    pipelineId: 'daily',
    pipelineSource: 'user',
  };
  return [
    {
      name: 'an unknown action with its worktrees in an array',
      action: {
        type: 'worktree_batch_prompt',
        targets: [{ workspaceId: projectId, worktreeId }],
      },
    },
    {
      name: 'a known action with its worktrees in an array',
      action: {
        type: 'worktree_prompt',
        workspaceId: projectId,
        existingWorktreeId: [worktreeId],
      },
    },
    {
      name: 'a workflow input with its worktrees in an array',
      action: {
        ...workflow,
        inputs: { project_id: projectId, task_id: [worktreeId] },
      },
    },
    {
      name: 'a workflow with an unknown target',
      action: {
        ...workflow,
        workspaceId: projectId,
        target: { kind: 'tasks', taskIds: [worktreeId] },
      },
    },
    {
      name: 'a workflow from an unknown source',
      action: { ...workflow, pipelineSource: 'elsewhere' },
    },
    {
      name: 'a chat message without its worktree',
      action: { type: 'worktree_session_prompt', workspaceId: projectId },
    },
    { name: 'an unknown action', action: { type: 'later' } },
    { name: 'no action', action: null },
    { name: 'an action that is text', action: 'worktree_prompt' },
  ];
}
